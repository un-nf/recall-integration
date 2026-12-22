/** A webhook supplies evidence, never a URL or credentials for a replacement. */
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { getBot, isUuid, leaveBot } from "../recall/bots.ts";
import { demoRequest, roomScope, startSession } from "./dispatch.ts";
import { hash, instant, latest, markStopped, transaction, withRoomLock } from "./store.ts";
import type { StatusEvent } from "./events.ts";

// Business policy for the demo. Only replace a bot for a confirmed platform failure. An admission denial, removal or ordinary hangup must stay final. Keep these reasons aligned with the provider's documented fatal subcodes.
const transient = new Set([
  "google_meet_internal_error", "zoom_connection_failed",
  "microsoft_teams_internal_error", "microsoft_teams_call_dropped",
]);
const delays = [5_000, 15_000];
// For multiple workers, schedule a durable recovery job keyed by the failed bot ID. Recheck stop requests and the current session under the shared room lock before replacing a bot.
const recovering = new Set<string>();

export async function stopRecovery(directory: string, botId: string) {
  if (!isUuid(botId)) throw new Error("Provide a valid Recall bot UUID.");
  transaction(directory, db => markStopped(db, botId.toLowerCase()));
}

// Persist stop intent first, even when the network is unavailable. Replays share a leave key.
export async function requestLeave(directory: string, botId: string, followRecovery = false) {
  let id = botId.toLowerCase();
  await stopRecovery(directory, id);
  const source = transaction(directory, db =>
    db.prepare("SELECT scope,meetingId,seq FROM sessions WHERE botId=?").get(id));
  return withRoomLock(directory, source ? String(source.scope) : hash([id]), async () => {
    const key = transaction(directory, db => {
      // A leave without an explicit ID follows a racing automatic replacement, never an unrelated meeting or a later manual rejoin.
      if (source && followRecovery) {
        const newer = db.prepare("SELECT botId,replacements FROM sessions WHERE meetingId=? AND seq>? ORDER BY seq")
          .all(source.meetingId, source.seq);
        if (newer.length && newer.every(s => Number(s.replacements) > 0)) {
          const replacement = newer.at(-1)?.botId;
          if (!isUuid(replacement)) throw new Error("Replacement unconfirmed. Check meeting:status and Recall Explorer.");
          id = replacement;
          markStopped(db, id);
        }
      }
      db.prepare("UPDATE stops SET leaveKey=coalesce(leaveKey,?) WHERE botId=?").run(randomUUID(), id);
      const stop = db.prepare("SELECT * FROM stops WHERE botId=?").get(id)!;
      return stop.accepted ? null : String(stop.leaveKey);
    });
    if (!key) return id;
    await leaveBot(id, key);
    transaction(directory, db => db.prepare("UPDATE stops SET accepted=1 WHERE botId=?").run(id));
    return id;
  });
}

function fresh(timestamp: string) {
  return Math.abs(Date.now() - Date.parse(timestamp)) <= 120_000;
}

export async function recoverBot(directory: string, event: StatusEvent, pause = (ms: number) => wait(ms)) {
  const meetingUrl = process.env.RECALL_TEST_MEETING_URL;
  if (process.env.RECALL_AUTO_RECOVERY !== "true" || !meetingUrl || event.event !== "bot.fatal" ||
      !event.subCode || !transient.has(event.subCode) || !fresh(event.updatedAt)) return;

  // A real CRM must load the owning customer, original actor, assistant and occurrence by bot ID. Never take a replacement URL from a webhook. This scaffold recovers only the currently selected demo customer's bot.
  const request = demoRequest(meetingUrl);
  const scope = roomScope(request);
  const token = hash([directory, scope, event.botId]);
  if (recovering.has(token)) return;
  recovering.add(token);
  try {
    const current = () => transaction(directory, db => {
      const row = latest(db, scope);
      if (row?.botId !== event.botId || !row.recoverable || row.replacements >= delays.length ||
          db.prepare("SELECT 1 FROM stops WHERE botId=?").get(event.botId) ||
          !db.prepare("SELECT 1 FROM control WHERE botId=?").get(event.botId)) return;
      return row;
    });
    const entry = current();
    if (!entry) return;
    await pause(delays[entry.replacements]);
    return await withRoomLock(directory, scope, async () => {
      if (!fresh(event.updatedAt) || !current()) return;
      const bot = await getBot(event.botId);
      const fatal = bot.status_changes.filter(c => c.code === "fatal")
        .sort((a,b) => instant(b.created_at) - instant(a.created_at))[0];
      if (!fatal || fatal.sub_code !== event.subCode || !fresh(fatal.created_at) || !fresh(event.updatedAt) ||
          bot.status_changes.some(c => ["call_ended", "recording_permission_denied"].includes(c.code) ||
            (["joining_call", "in_waiting_room", "in_call_recording", "in_call_not_recording"].includes(c.code) &&
              instant(c.created_at) > instant(fatal.created_at))) ||
          !current()) return;
      const replacement = await startSession(directory, scope, request, true, entry);
      return replacement.id;
    });
  } finally {
    recovering.delete(token);
  }
}

// Replay just the recent verified evidence on restart. A completed or superseded session is excluded by the same checks as a new webhook.
export function recentFailures(directory: string): StatusEvent[] {
  return transaction(directory, db => db.prepare(`SELECT e.botId,e.updatedAt,e.subCode
    FROM events e JOIN control c ON e.botId=c.botId
    WHERE e.event='bot.fatal' AND e.receivedAt>=? ORDER BY e.receivedAt DESC`)
    .all(Date.now() - 120_000).map(row => ({
      event: "bot.fatal", channel: "dashboard", botId: String(row.botId),
      updatedAt: String(row.updatedAt), subCode: String(row.subCode),
    })));
}