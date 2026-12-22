/** Translate the host's input once and expose only the bot fields it needs. */
import { randomUUID } from "node:crypto";
import { publicHttpsUrl } from "../config.ts";
import { RecallNetworkError, requestRecall, retryIdempotent } from "./client.ts";
import type { BotRecording, BotStatusChange, CreateBotRequest, RecallBot } from "./types.ts";

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

export function validTimestamp(value: string) {
  // Require a timezone. Date.parse alone accepts dates such as "1" and rolls over February 30.
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) return false;
  const date = value.slice(0,10);
  return new Date(date).toISOString().slice(0,10) === date;
}

export function parseMeetingUrl(meetingUrl: string): URL {
  const url = publicHttpsUrl(meetingUrl);
  if (!url) {
    throw new Error("Provide a public HTTPS meeting URL without embedded credentials.");
  }
  return url;
}

interface BotOptions {
  meetingUrl: string;
  botName?: string;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
  automaticLeave?: CreateBotRequest["automatic_leave"];
  recordingConfig?: CreateBotRequest["recording_config"];
}

// The network can return any JSON value, regardless of our TypeScript interfaces.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readStatus(change: unknown): BotStatusChange {
  const { code, created_at, sub_code } = isRecord(change) ? change : {};
  if (typeof code !== "string" || !/^[\w.-]{1,150}$/.test(code) || typeof created_at !== "string" ||
      !validTimestamp(created_at) || (sub_code != null && (typeof sub_code !== "string" || !/^[\w.-]{1,150}$/.test(sub_code)))) {
    throw new Error("Recall returned an invalid bot status change.");
  }
  return { code, created_at, sub_code: sub_code ?? null };
}

async function readBot(response: Response, expectedId?: string): Promise<RecallBot> {
  const bot: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) {
      throw new RecallNetworkError("Recall stopped sending the bot response.");
    }
    throw new Error("Could not read the Recall bot response as JSON.");
  });
  if (!isRecord(bot) || !isUuid(bot.id) ||
      (expectedId && bot.id.toLowerCase() !== expectedId.toLowerCase())) {
    throw new Error("Recall returned a missing, invalid or unexpected bot ID.");
  }
  if (!Array.isArray(bot.status_changes)) {
    throw new Error("Recall returned no bot status history.");
  }
  const result: RecallBot = { id: bot.id, status_changes: bot.status_changes.map(readStatus) };
  if (isRecord(bot.metadata) && isUuid(bot.metadata.meeting_id)) {
    result.association = { meetingId: bot.metadata.meeting_id.toLowerCase() };
    if (isUuid(bot.metadata.session_id)) result.association.sessionId = bot.metadata.session_id.toLowerCase();
  }
  if (bot.recordings !== undefined) {
    if (!Array.isArray(bot.recordings)) throw new Error("Recall returned invalid recordings.");
    result.recordings = bot.recordings.map(readRecording);
  }
  return result;
}

function readRecording(value: unknown): BotRecording {
  if (!isRecord(value) || !isUuid(value.id) ||
      !isRecord(value.status) || typeof value.status.code !== "string") {
    throw new Error("Recall returned an invalid recording.");
  }
  const startedAtMs = typeof value.started_at === "string" && validTimestamp(value.started_at) ? Date.parse(value.started_at) : NaN;
  const media = isRecord(value.media_shortcuts) ? value.media_shortcuts : {};
  return {
    id: value.id,
    status: value.status.code,
    ...(Number.isFinite(startedAtMs) ? { startedAtMs } : {}),
    videoAvailable: hasDownload(media.video_mixed),
    transcriptAvailable: hasDownload(media.transcript),
  };
}

// Signed URLs grant access to the media. Keep them out of logs and saved bot state.
function hasDownload(media: unknown): boolean {
  if (!isRecord(media) || !isRecord(media.data)) return false;
  const url = media.data.download_url;
  return typeof url === "string" && URL.parse(url)?.protocol === "https:";
}

export async function createBot({
  meetingUrl, botName, metadata, recordingConfig, automaticLeave, idempotencyKey = randomUUID(),
}: BotOptions): Promise<RecallBot> {
  if (!isUuid(idempotencyKey)) throw new Error("Use a UUID for the bot creation key.");
  const body: CreateBotRequest = { meeting_url: parseMeetingUrl(meetingUrl).href };
  if (recordingConfig) body.recording_config = recordingConfig;
  if (automaticLeave) body.automatic_leave = automaticLeave;
  if (botName !== undefined) {
    if (!botName.trim() || botName.trim().length > 100) {
      throw new Error("Use a bot name between 1 and 100 characters.");
    }
    body.bot_name = botName.trim();
  }
  if (metadata !== undefined) {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        Object.values(metadata).some(value => typeof value !== "string" || value.length > 500)) {
      throw new Error("Use a metadata object with string values of at most 500 characters.");
    }
    body.metadata = { ...metadata };
  }
  // A fresh key belongs to a new logical call, never to an individual HTTP attempt.
  return retryIdempotent(async () => readBot(await requestRecall("POST", "bot/", body, idempotencyKey)));
}

function botPath(id: string): string {
  if (!isUuid(id)) throw new Error("Provide a valid Recall bot UUID.");
  return `bot/${id}/`;
}

export async function getBot(id: string): Promise<RecallBot> {
  return readBot(await requestRecall("GET", botPath(id)), id);
}

export async function leaveBot(id: string, key: string = randomUUID()): Promise<void> {
  // Recall acknowledges the POST without returning a bot to parse.
  const path = `${botPath(id)}leave_call/`;
  const response = await retryIdempotent(() => requestRecall("POST", path, {}, key));
  await response.body?.cancel();
}

export async function checkAccess() {
  const response = await requestRecall("GET", "bot/");
  await response.body?.cancel();
  return response.status;
}