/** Download the finalized artifact already produced by the live transcription request. No second transcription job and no credentials on storage requests. */
import { isUuid, validTimestamp } from "./bots.ts";
import { requestRecall } from "./client.ts";
import { readUtterance } from "../meetings/transcript.ts";

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid media response.");
  return value as Record<string, unknown>;
}

function timestamp(value: unknown) {
  return typeof value === "string" && validTimestamp(value) ? Date.parse(value) : null;
}

// Only accept the Recall storage origins used by this integration. Add a new regional origin here after verifying it, never from a request or webhook.
function storageUrl(value: unknown) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port ||
      !/^(?:[a-z0-9-]+-)?recallai-production-bot-data\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)) {
    throw new Error("Unexpected media origin.");
  }
  return url;
}

function artifact(value: unknown) {
  if (!value) return { status: "missing" };
  const media = object(value);
  const status = object(media.status).code;
  if (!isUuid(media.id) || typeof status !== "string") throw new Error("Invalid media metadata.");
  const url = status === "done" && media.data ? object(media.data).download_url : null;
  // URL remains inside the closure. JSON serialization cannot expose it.
  return {
    id: media.id.toLowerCase(), status,
    open: url ? async (signal: AbortSignal, range?: string) => {
      const response = await fetch(storageUrl(url), {
        method: "GET", redirect: "error", signal, credentials: "omit",
        headers: range ? { Range: range } : {},
      });
      if (![200, 206].includes(response.status) || !response.body || (!range && response.status !== 200)) {
        await response.body?.cancel();
        throw new Error("Media unavailable.");
      }
      return response;
    } : undefined,
  };
}

export interface MediaOwner { botId: string; sessionId: string; meetingId: string }

export async function recordings(owner: MediaOwner) {
  if (!isUuid(owner.botId)) throw new Error("Invalid bot ID.");
  const response = await requestRecall("GET", "bot/" + owner.botId + "/");
  const bot = object(await response.json());
  const metadata = object(bot.metadata);
  if (!isUuid(bot.id) || bot.id.toLowerCase() !== owner.botId ||
      metadata.meeting_id !== owner.meetingId || metadata.session_id !== owner.sessionId ||
      !Array.isArray(bot.recordings)) throw new Error("Unexpected media owner.");
  const seen = new Set<string>();
  return bot.recordings.map(value => {
    const recording = object(value);
    if (!isUuid(recording.id) || seen.has(recording.id.toLowerCase())) throw new Error("Invalid recording ID.");
    const recordingId = recording.id.toLowerCase();
    seen.add(recordingId);
    const media = object(recording.media_shortcuts ?? {});
    const started = timestamp(recording.started_at), ended = timestamp(recording.completed_at);
    const status = object(recording.status).code;
    return { recordingId, started, expires: timestamp(recording.expires_at),
      duration: started !== null && ended !== null && ended >= started ? (ended - started) / 1000 : null,
      unavailable: status === "deleted" || status === "failed",
      transcript: artifact(media.transcript), video: artifact(media.video_mixed) };
  }).sort((a, b) => (a.started ?? Infinity) - (b.started ?? Infinity));
}

export type Recording = Awaited<ReturnType<typeof recordings>>[number];

export function expired(recording: Recording) {
  return recording.unavailable || (recording.expires !== null && recording.expires <= Date.now());
}

// Preserve every nonempty utterance and its word clock. No merging by name, guessing missing identities, or confusing simultaneous speech with duplicates.
export function readFinalTranscript(value: unknown, recordingId: string) {
  if (!Array.isArray(value)) throw new Error("Invalid transcript format.");
  return value.flatMap(item => {
    const row = object(item);
    if (Array.isArray(row.words) && !row.words.length) return [];
    const line = readUtterance(row, 0);
    const words = (row.words as unknown[]).map(word => {
      const w = object(word);
      const start = w.start_timestamp == null ? null : object(w.start_timestamp).relative as number;
      const end = w.end_timestamp == null ? null : object(w.end_timestamp).relative as number;
      if (start !== null && end !== null && end < start) throw new Error("Invalid word clock.");
      return { text: String(w.text), start, end };
    });
    return [{ ...line, recordingId, words }];
  }).sort((a, b) => (a.startSeconds ?? Infinity) - (b.startSeconds ?? Infinity));
}

export async function downloadTranscript(recording: Recording) {
  if (expired(recording) || !recording.transcript.open) throw new Error("Transcript unavailable.");
  const response = await recording.transcript.open(AbortSignal.timeout(30_000));
  const limit = 32 * 1024 * 1024;
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Transcript exceeds the local size limit.");
    }
    chunks.push(value);
  }
  return readFinalTranscript(JSON.parse(Buffer.concat(chunks).toString("utf8")), recording.recordingId);
}

// Streaming extension point for a consented worker. Resolve a fresh URL at access time. A processor receives bytes, never the workspace key.
export async function openVideo(owner: MediaOwner, id: string, signal: AbortSignal, range?: string) {
  if (!isUuid(id) || (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))) throw new Error("Invalid video request.");
  const recording = (await recordings(owner)).find(r => r.recordingId === id);
  if (!recording?.video.open || expired(recording)) throw new Error("Video unavailable.");
  return recording.video.open(signal, range);
}