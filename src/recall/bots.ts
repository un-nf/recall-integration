/** Translate the host's input once and expose only the bot fields it needs. */
import { requestRecall } from "./client.ts";
import type { BotStatusChange, CreateBotRequest, RecallBot } from "./types.ts";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

interface BotOptions {
  meetingUrl: string;
  botName?: string;
  metadata?: Record<string, string>;
}

// The network can return any JSON value, regardless of our TypeScript interfaces.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStatus(change: unknown): BotStatusChange {
  const { code, created_at, sub_code } = isRecord(change) ? change : {};
  if (typeof code !== "string" || !code || typeof created_at !== "string" ||
      !Number.isFinite(Date.parse(created_at)) || (sub_code != null && typeof sub_code !== "string")) {
    throw new Error("Recall returned an invalid bot status change.");
  }
  return { code, created_at, sub_code: sub_code ?? null };
}

async function readBot(response: Response, expectedId?: string): Promise<RecallBot> {
  const bot: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error("Recall timed out while sending the bot response.");
    }
    throw new Error("Could not read the Recall bot response as JSON.");
  });
  if (!isRecord(bot) || typeof bot.id !== "string" || !uuid.test(bot.id) ||
      (expectedId && bot.id.toLowerCase() !== expectedId.toLowerCase())) {
    throw new Error("Recall returned a missing, invalid or unexpected bot ID.");
  }
  if (!Array.isArray(bot.status_changes)) {
    throw new Error("Recall returned no bot status history.");
  }
  return { id: bot.id, status_changes: bot.status_changes.map(readStatus) };
}

export async function createBot({ meetingUrl, botName, metadata }: BotOptions): Promise<RecallBot> {
  const url = URL.parse(meetingUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Provide an HTTPS meeting URL without embedded credentials.");
  }
  const body: CreateBotRequest = { meeting_url: meetingUrl.trim() };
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
    body.metadata = metadata;
  }
  return readBot(await requestRecall("POST", "bot/", body));
}

function botPath(id: string): string {
  if (!uuid.test(id)) throw new Error("Provide a valid Recall bot UUID.");
  return `bot/${id}/`;
}

export async function getBot(id: string): Promise<RecallBot> {
  return readBot(await requestRecall("GET", botPath(id)), id);
}

export async function leaveBot(id: string): Promise<void> {
  // Recall acknowledges the POST without returning a bot to parse.
  const response = await requestRecall("POST", `${botPath(id)}leave_call/`, {});
  await response.body?.cancel();
}

export async function checkAccess() {
  const response = await requestRecall("GET", "bot/");
  await response.body?.cancel();
  return response.status;
}