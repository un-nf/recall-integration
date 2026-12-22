/** Use Recall's inventory and usage APIs. Keep meeting URLs, names, metadata and download links out of both the CLI output and the operations database. */
import { recallRegion } from "../config.ts";
import { isUuid, readStatus, validTimestamp } from "./bots.ts";
import { requestRecall } from "./client.ts";

async function readObject(path: string) {
  const response = await requestRecall("GET", path);
  const value: unknown = await response.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Recall response.");
  return value as Record<string, unknown>;
}

export async function usageSeconds() {
  // Omitting date bounds requests all workspace history in the selected region. This number can lag recent calls. Never use it to admit concurrent requests.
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
  return { bots: results.map(summary), count, next };
}

// Use Recall's next query verbatim, but never follow a different host or API path with the workspace token.
function nextPage(next: string) {
  const list = new URL("https://" + recallRegion() + ".recall.ai/api/v1/bot/");
  const url = URL.parse(next, list.href);
  if (!url || url.origin !== list.origin || url.pathname !== list.pathname || !url.search ||
      url.username || url.password || url.hash) return null;
  return "bot/" + url.search;
}

const openStatuses = ["ready", "joining_call", "in_waiting_room", "in_call_not_recording",
  "recording_permission_allowed", "recording_permission_denied", "in_call_recording", "call_ended", "recording_done"];

export async function workspaceBots() {
  const first = await page("bot/");
  if (first.next === null) return { total: first.count, bots: first.bots, partial: first.bots.length !== first.count };

  // Avoid paging through years of completed meetings. The first count is for the entire workspace.
  const bots = new Map<string, ListedBot>();
  const visited = new Set<string>();
  let path: string | null = "bot/?" + openStatuses.map(code => "status=" + code).join("&");
  let expected: number | undefined;
  let changed = false;
  while (path && visited.size < 40 && !visited.has(path)) {
    visited.add(path);
    const current = await page(path);
    expected ??= current.count;
    if (expected !== current.count) changed = true;
    for (const bot of current.bots) bots.set(bot.id, bot);
    if (current.next === null) {
      return { total: first.count, bots: [...bots.values()], partial: changed || bots.size !== current.count };
    }
    path = nextPage(current.next);
  }
  return { total: first.count, bots: [...bots.values()], partial: true };
}