/** Use Recall's inventory and usage APIs. Keep meeting URLs, names, metadata
 * and download links out of both the CLI output and the operations database.
 */
import { isUuid, readStatus, validTimestamp } from "./bots.ts";
import { requestRecall } from "./client.ts";

async function readObject(path: string) {
  const response = await requestRecall("GET", path);
  const value: unknown = await response.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Recall response.");
  return value as Record<string, unknown>;
}

export async function usageSeconds() {
  // Omitting date bounds requests all workspace history in the selected region.
  // This number can lag recent calls. Never use it to admit concurrent requests.
  const { bot_total } = await readObject("billing/usage/");
  if (typeof bot_total !== "number" || !Number.isFinite(bot_total) || bot_total < 0) {
    throw new Error("Invalid Recall usage total.");
  }
  return bot_total;
}

function summary(value: unknown) {
  if (!value || typeof value !== "object" || !("id" in value) || !isUuid(value.id) ||
      !("status_changes" in value) || !Array.isArray(value.status_changes)) {
    throw new Error("Invalid Recall bot list entry.");
  }
  const join = "join_at" in value ? value.join_at : null;
  if (join != null && (typeof join !== "string" || !validTimestamp(join))) throw new Error("Invalid join time.");
  return { id: value.id.toLowerCase(), status_changes: value.status_changes.map(readStatus),
    joinAt: join ? Date.parse(join) : null };
}

export type ListedBot = ReturnType<typeof summary>;

async function page(path: string) {
  const { results, count, next } = await readObject(path);
  if (!Array.isArray(results) || typeof count !== "number" || !Number.isSafeInteger(count) ||
      count < results.length || (next !== null && typeof next !== "string")) {
    throw new Error("Invalid Recall pagination.");
  }
  return { bots: results.map(summary), count, more: next !== null };
}

// Fetch a count for all visible records. For larger workspaces ask Recall to
// filter the remaining work to open or processing bots. Page numbers are built
// locally so a response can never redirect our credentials to another URL.
const openStatuses = ["ready", "joining_call", "in_waiting_room", "in_call_not_recording",
  "recording_permission_allowed", "recording_permission_denied", "in_call_recording", "call_ended", "recording_done"];
export async function workspaceBots() {
  const first = await page("bot/");
  if (!first.more) return { total: first.count, bots: first.bots, partial: first.bots.length !== first.count };
  const query = openStatuses.map(code => "status=" + code).join("&");
  const bots = new Map<string, ListedBot>();
  // Stay below the List Bots rate limit. Membership can change while paging.
  for (let n = 1; n <= 40; n++) {
    const current = await page(`bot/?${query}&page=${n}`);
    for (const bot of current.bots) bots.set(bot.id, bot);
    if (!current.more) return { total: first.count, bots: [...bots.values()], partial: bots.size !== current.count };
  }
  return { total: first.count, bots: [...bots.values()], partial: true };
}