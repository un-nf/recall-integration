/** Final utterances stay in memory. Use participant IDs within a meeting,
 * since different speakers can have the same display name.
 */
import { stripVTControlCharacters } from "node:util";
import { getBot } from "../recall/bots.ts";
import { WebhookError } from "../recall/webhooks.ts";
import { context, warningTag } from "./logging.ts";
import type { LiveEvent } from "./events.ts";

export interface Utterance {
  speakerId: number | null;
  speakerName: string | null;
  text: string;
  startSeconds: number | null;
  endSeconds: number | null;
  receivedAtMs: number;
}

function relative(timestamp: unknown): number | null {
  if (timestamp == null) return null;
  if (typeof timestamp !== "object" || !("relative" in timestamp)) throw new WebhookError(400);
  const value = timestamp.relative;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new WebhookError(400);
  return value;
}

export function readUtterance(details: Record<string, unknown>, receivedAtMs: number): Utterance {
  const participant = details.participant ?? {};
  if (typeof participant !== "object" || Array.isArray(participant)) throw new WebhookError(400);
  const id = "id" in participant ? participant.id : null;
  const name = "name" in participant ? participant.name : null;
  if (id != null && (typeof id !== "number" || !Number.isSafeInteger(id))) throw new WebhookError(400);
  if (name != null && typeof name !== "string") throw new WebhookError(400);
  if (!Array.isArray(details.words) || !details.words.length) throw new WebhookError(400);
  const words = details.words.map((word: unknown) => {
    if (!word || typeof word !== "object" || !("text" in word) || typeof word.text !== "string") {
      throw new WebhookError(400);
    }
    return {
      text: word.text.trim(),
      start: relative("start_timestamp" in word ? word.start_timestamp : null),
      end: relative("end_timestamp" in word ? word.end_timestamp : null),
    };
  });
  const text = words.map(word => word.text).join(" ").replace(/\s+([,.!?;:])/g, "$1").trim();
  const startSeconds = words[0].start;
  const endSeconds = words[words.length - 1].end;
  if (!text || (startSeconds !== null && endSeconds !== null && endSeconds < startSeconds)) {
    throw new WebhookError(400);
  }
  return { speakerId: id ?? null, speakerName: name?.trim() || null, text, startSeconds, endSeconds, receivedAtMs };
}

// Names and speech are untrusted terminal input. Keep each utterance on one line.
function oneLine(text: string) {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

function delayMs(receivedAtMs: number, endSeconds: number | null, startMs?: number) {
  return startMs !== undefined && endSeconds !== null ? receivedAtMs - startMs - endSeconds * 1000 : NaN;
}

function delayLabel(lag: number) {
  return Number.isFinite(lag) && lag >= 0 ? `~${Math.round(lag)} ms` : "timing unavailable";
}

export function formatUtterance(line: Utterance, recordingStartMs?: number | "pending") {
  const seconds = Math.floor(line.startSeconds ?? 0);
  const time = line.startSeconds === null ? "--:--"
    : [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
  const name = oneLine(line.speakerName ?? "") || "Speaker";
  const speaker = line.speakerId === null ? name : `${name} (#${line.speakerId})`;
  const timing = recordingStartMs === "pending" ? "timing pending"
    : delayLabel(delayMs(line.receivedAtMs, line.endSeconds, recordingStartMs));
  return `[${time}] ${speaker}  |  ${oneLine(line.text)}  |  ${timing}`;
}

async function recordingStart(botId: string, recordingId: string) {
  const bot = await getBot(botId);
  return bot.recordings?.find(recording => recording.id === recordingId)?.startedAtMs;
}

/** Look up the recording clock once per recording. Never delay webhook
 * acknowledgement or the first spoken line while waiting for the API.
 */
export function createLiveDisplay(lookup = recordingStart, print: (line: string) => void = console.log) {
  const starts = new Map<string, number | undefined>();
  return (event: LiveEvent) => {
    const { recordingId, botId, utterance } = event;
    const tag = context(event);
    const known = starts.has(recordingId);
    const start = !known && utterance.endSeconds !== null ? "pending" : starts.get(recordingId);
    const { receivedAtMs, endSeconds } = utterance;
    const warning = warningTag(delayMs(receivedAtMs, endSeconds, starts.get(recordingId)));
    print(`[LIVE]${warning} ${tag} ${formatUtterance(utterance, start)}`);
    if (known) return;
    if (starts.size >= 64) starts.delete(starts.keys().next().value!);
    starts.set(recordingId, undefined);
    void lookup(botId, recordingId).then(ms => {
      if (!starts.has(recordingId)) return;
      starts.set(recordingId, ms);
      if (endSeconds !== null) {
        const lag = delayMs(receivedAtMs, endSeconds, ms);
        print(`[LIVE]${warningTag(lag)} ${tag} First speech delivery | ${delayLabel(lag)}`);
      }
    }).catch(() => {
      print(`[LIVE] ${tag} Could not load recording start time. Speech will continue without timing.`);
    });
  };
}