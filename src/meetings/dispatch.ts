/**
 * A room can host many calls over time. Within one customer, only one instance
 * of a given assistant should be joining or recording in that room at a time.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getRecallConfig, liveRecordingConfig } from "../config.ts";
import { createBot, getBot, isUuid, parseMeetingUrl } from "../recall/bots.ts";

export interface MeetingRequest {
  customerId: string;
  assistantId: string;
  meetingUrl: string;
}

const replayWindow = 55 * 60_000;
const ended = new Set(["call_ended", "done", "fatal", "media_expired"]);
const pending = new Map<string, Promise<{ id: string; reused: boolean }>>();

function roomIdentity(url: URL): string {
  // These platforms put the room ID in the path. Admission and account
  // parameters can differ between people joining the same room.
  if (url.hostname === "meet.google.com" && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname)) {
    return "meet:" + url.pathname.split("/")[1].toLowerCase();
  }
  if (url.hostname === "zoom.us" || url.hostname.endsWith(".zoom.us")) {
    const match = url.pathname.match(/^\/(?:j|wc)\/(\d+)(?:\/|$)/);
    if (match) return "zoom:" + match[1];
  }
  if (["teams.microsoft.com", "teams.live.com"].includes(url.hostname) &&
      /^\/(?:l\/meetup-join|meet)\//.test(url.pathname)) {
    return url.origin + url.pathname.replace(/\/$/, "");
  }
  // Unknown platforms can encode the meeting ID in the query or fragment.
  return url.href;
}

export function demoRequest(meetingUrl: string): MeetingRequest {
  return { customerId: "demo-customer", assistantId: "sales-coach", meetingUrl };
}

export function roomFolder(directory: string, request: MeetingRequest) {
  const { region } = getRecallConfig();
  const { customerId, assistantId, meetingUrl } = request;
  if (!customerId?.trim() || !assistantId?.trim()) throw new Error("Customer and assistant IDs are required.");
  const url = parseMeetingUrl(meetingUrl);
  const scope = [region, customerId.trim(), assistantId.trim(), roomIdentity(url)];
  const fingerprint = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  return join(directory, "calls", fingerprint);
}

export async function dispatchBot(directory: string, request: MeetingRequest) {
  const folder = roomFolder(directory, request);
  const current = pending.get(folder);
  if (current) return { id: (await current).id, reused: true };
  const operation = selectBot(folder, request.meetingUrl);
  pending.set(folder, operation);
  try {
    return await operation;
  } finally {
    pending.delete(folder);
  }
}

export async function latestAttempt(folder: string) {
  const files = await readdir(folder);
  let sequence = 0;
  for (const file of files) {
    const match = file.match(/^(\d+)\.json$/);
    if (match) sequence = Math.max(sequence, Number(match[1]));
  }
  const path = join(folder, String(sequence));
  const id = files.includes(sequence + ".id") ? await readFile(path + ".id", "utf8") : undefined;
  return { sequence, id, path };
}

async function selectBot(folder: string, meetingUrl: string) {
  await mkdir(folder, { recursive: true });
  const { id, sequence } = await latestAttempt(folder);
  if (id !== undefined) {
    const bot = await getBot(id);
    // Fail closed on empty, unfamiliar or intermediate statuses.
    if (!bot.status_changes.some(change => ended.has(change.code))) {
      return { id, reused: true };
    }
  }
  const next = id ? sequence + 1 : sequence || 1;
  return startAttempt(join(folder, String(next)), meetingUrl);
}

interface Operation {
  key: string;
  startedAt: number;
  meetingId: string;
  replacements: number;
  recoverable: boolean;
}

export async function startAttempt(path: string, meetingUrl: string, previous?: Operation) {
  const recordingConfig = liveRecordingConfig();
  const operation = await reserve(path + ".json", previous);
  const age = Date.now() - operation.startedAt;
  if (age < 0 || age >= replayWindow) {
    throw new Error("Unconfirmed create outside the safe retry window. Check Recall Explorer first.");
  }
  if (previous && operation.meetingId !== previous.meetingId) {
    throw new Error("A different meeting has already started.");
  }
  const bot = await createBot({
    meetingUrl, botName: "Recall Test Recorder", idempotencyKey: operation.key,
    metadata: { meeting_id: operation.meetingId }, recordingConfig,
  });
  await writeFile(path + ".id", bot.id, { mode: 0o600 });
  return { id: bot.id, reused: false };
}

async function reserve(path: string, previous?: Operation): Promise<Operation> {
  const entry = {
    key: randomUUID(), startedAt: Date.now(), meetingId: previous?.meetingId ?? randomUUID(),
    replacements: previous ? previous.replacements + 1 : 0,
    recoverable: process.env.RECALL_AUTO_RECOVERY === "true",
  };
  try {
    // Concurrent CLI and webhook processes must share one creation key.
    await writeFile(path, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
    return entry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readOperation(path);
}

export async function readOperation(path: string): Promise<Operation> {
  const raw = await readFile(path, "utf8");
  let saved: Partial<Operation>;
  try {
    saved = JSON.parse(raw);
  } catch {
    throw new Error("Cannot read the saved operation. Check Recall Explorer before retrying.");
  }
  if (!isUuid(saved?.key) || typeof saved.startedAt !== "number" || !Number.isSafeInteger(saved.startedAt)) {
    throw new Error("Invalid saved operation. Check Recall Explorer before retrying.");
  }
  // Reservations from before webhook support remain retryable but cannot auto-rejoin.
  if (saved.meetingId === undefined) {
    return { key: saved.key, startedAt: saved.startedAt, meetingId: randomUUID(), replacements: 0, recoverable: false };
  }
  if (!isUuid(saved.meetingId) || typeof saved.replacements !== "number" ||
      !Number.isInteger(saved.replacements) || saved.replacements < 0 || saved.replacements > 2) {
    throw new Error("Invalid meeting history. Check Recall Explorer before retrying.");
  }
  return {
    key: saved.key, startedAt: saved.startedAt, meetingId: saved.meetingId,
    replacements: saved.replacements, recoverable: saved.recoverable === true,
  };
}