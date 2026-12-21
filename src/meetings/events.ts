/** Dashboard updates describe resource state. Real-time events carry speech.
 * Preserve only the fields needed for dispatch and delivery diagnostics.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isUuid } from "../recall/bots.ts";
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

export function parseEvent(channel: Channel, value: unknown): StatusEvent | LiveEvent | undefined {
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
    if (!Array.isArray(details.words) || !details.words.every(word => typeof object(word).text === "string")) {
      throw new WebhookError(400);
    }
    return {
      channel: "live", event, botId, recordingId: resourceId(data.recording),
      transcriptId: resourceId(data.transcript), wordCount: details.words.length,
    };
  }

  const { updated_at, sub_code } = details;
  if (details.code !== event.split(".")[1] || typeof updated_at !== "string" ||
      !Number.isFinite(Date.parse(updated_at)) ||
      (sub_code != null && (typeof sub_code !== "string" || !/^[\w.-]{1,150}$/.test(sub_code)))) {
    throw new WebhookError(400);
  }
  return {
    channel: "dashboard", event, botId, updatedAt: updated_at, subCode: sub_code ?? null,
    recordingId: event.startsWith("bot.") ? undefined : resourceId(data.recording),
    transcriptId: event.startsWith("transcript.") ? resourceId(data.transcript) : undefined,
  };
}

// The unique delivery ID survives retries. Never use an untrusted header as a path.
export async function recordDelivery(directory: string, deliveryId: string, event: StatusEvent | LiveEvent) {
  const digest = createHash("sha256").update(deliveryId).digest("hex");
  const folder = join(directory, "events", event.botId, event.channel);
  await mkdir(folder, { recursive: true });
  try {
    await writeFile(join(folder, digest + ".json"), JSON.stringify(event), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}