/** Dashboard updates describe resource state. Real-time events carry speech. Preserve only the fields needed for dispatch and delivery diagnostics. */
import { createHash } from "node:crypto";
import { hash, markStopped, statusIdentity, transaction } from "./store.ts";
import { readUtterance, type Utterance } from "./transcript.ts";
import { supersededBy, type StatusFact } from "./lifecycle.ts";
import { releaseBot } from "./limits.ts";
import { isUuid, validTimestamp } from "../recall/bots.ts";
import { WebhookError, type Channel } from "../recall/webhooks.ts";

export interface StatusEvent {
  channel: "dashboard";
  event: string;
  botId: string;
  updatedAt: string;
  subCode: string | null;
  recordingId?: string;
  transcriptId?: string;
}

export interface LiveEvent {
  channel: "live";
  event: "transcript.data";
  botId: string;
  recordingId: string;
  transcriptId: string;
  wordCount: number;
  utterance: Utterance;
}

const botEvents = new Set([
  "bot.joining_call", "bot.in_waiting_room", "bot.in_call_not_recording",
  "bot.recording_permission_allowed", "bot.recording_permission_denied",
  "bot.in_call_recording", "bot.call_ended", "bot.done", "bot.fatal",
]);
const artifactEvent = /^(recording|transcript)\.(processing|done|failed|deleted)$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WebhookError(400);
  return value as Record<string, unknown>;
}

function resourceId(value: unknown) {
  const id = object(value).id;
  if (!isUuid(id)) throw new WebhookError(400);
  return id.toLowerCase();
}

export function parseEvent(channel: Channel, value: unknown, receivedAtMs = Date.now()): StatusEvent | LiveEvent | undefined {
  const envelope = object(value);
  const event = envelope.event;
  if (typeof event !== "string" || !event) throw new WebhookError(400);
  const live = event === "transcript.data";
  if (!live && !botEvents.has(event) && !artifactEvent.test(event)) return;
  if (live !== (channel === "live")) throw new WebhookError(422);

  const data = object(envelope.data);
  const details = object(data.data);
  const botId = resourceId(data.bot);
  if (live) {
    // A finalized event can be a fragment. Keep the recording and participant IDs for coaching after verification and deduplication.
    if (!Array.isArray(details.words)) throw new WebhookError(400);
    return {
      channel: "live", event, botId, recordingId: resourceId(data.recording),
      transcriptId: resourceId(data.transcript), wordCount: details.words.length,
      utterance: readUtterance(details, receivedAtMs),
    };
  }

  const { updated_at, sub_code } = details;
  if (details.code !== event.split(".")[1] || typeof updated_at !== "string" ||
      !validTimestamp(updated_at) ||
      (sub_code != null && (typeof sub_code !== "string" || !/^[\w.-]{1,150}$/.test(sub_code)))) {
    throw new WebhookError(400);
  }
  return {
    channel: "dashboard", event, botId, updatedAt: updated_at, subCode: sub_code ?? null,
    recordingId: event.startsWith("bot.") ? undefined : resourceId(data.recording),
    transcriptId: event.startsWith("transcript.") ? resourceId(data.transcript) : undefined,
  };
}

export interface DeliveryResult {
  duplicate: boolean;
  supersededBy?: string;
}

// Boolean convenience for consumers interested only in first deliveries.
export function recordDelivery(directory: string, deliveryId: string, event: StatusEvent | LiveEvent,
    receivedAt = Date.now()) {
  return !saveDelivery(directory, deliveryId, event, receivedAt).duplicate;
}

// Dedupe both the delivery and the logical event. For speech without stable timing, only a repeated delivery ID is safe to collapse.
export function saveDelivery(directory: string, deliveryId: string, event: StatusEvent | LiveEvent,
    receivedAt = Date.now()): DeliveryResult {
  const digest = createHash("sha256").update(deliveryId).digest("hex");
  const { botId, recordingId, transcriptId } = event;
  let identity = digest;
  if (event.channel === "dashboard") identity = statusIdentity(event);
  else {
    const { startSeconds, endSeconds, speakerId, text } = event.utterance;
    if (startSeconds !== null && endSeconds !== null && speakerId !== null && endSeconds > startSeconds) {
      identity = hash([botId, recordingId, transcriptId, speakerId, startSeconds, endSeconds, text]);
    }
  }
  return transaction(directory, db => {
    if (!db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?)").run(digest, identity).changes) {
      return { duplicate: true };
    }
    if ((recordingId && db.prepare("SELECT 1 FROM events WHERE recordingId=? AND botId<>? LIMIT 1")
          .get(recordingId, botId)) ||
        (transcriptId && db.prepare("SELECT 1 FROM events WHERE transcriptId=? AND recordingId<>? LIMIT 1")
          .get(transcriptId, recordingId!))) {
      throw new WebhookError(422);
    }
    const status = event.channel === "dashboard" ? event : undefined;
    const saved = db.prepare(`INSERT INTO events(identity,botId,event,updatedAt,receivedAt,subCode,recordingId,
      transcriptId,wordCount) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO NOTHING`).run(
      identity, botId, event.event, status?.updatedAt ?? null, receivedAt, status?.subCode ?? null,
      recordingId ?? null, transcriptId ?? null, event.channel === "live" ? event.wordCount : null);
    if (!saved.changes) return { duplicate: true };
    // For durable delivery, insert an outbox entry keyed by identity here in the same transaction. The ledger omits speech, so replaying captions requires a separate retention decision.
    if (["bot.call_ended", "bot.done", "bot.fatal"].includes(event.event)) releaseBot(db, botId);
    if (event.event === "bot.call_ended" || event.event === "bot.recording_permission_denied") {
      markStopped(db, botId);
    }
    if (!status) return { duplicate: false };

    // Classify against the same committed history as the insert. IS also matches NULL, so a bot never competes with its own media resources.
    const prior = db.prepare(`SELECT event,updatedAt FROM events WHERE botId=? AND updatedAt IS NOT NULL
      AND recordingId IS ? AND transcriptId IS ? AND identity<>?`)
      .all(botId, recordingId ?? null, transcriptId ?? null, identity) as unknown as StatusFact[];
    return { duplicate: false, supersededBy: supersededBy(status, prior) };
  });
}