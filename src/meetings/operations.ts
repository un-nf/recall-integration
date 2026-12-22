/** Operator-only view across a workspace. Never expose this through the public webhook tunnel or show another customer's bot IDs in an embedded CRM. */
import { usageSeconds, workspaceBots, type ListedBot } from "../recall/workspace.ts";
import type { BotStatusChange } from "../recall/types.ts";
import { RecallHttpError } from "../recall/client.ts";
import { automaticLeave, botLimits, releaseBot } from "./limits.ts";
import { instant, transaction } from "./store.ts";

const exits = new Set(["call_ended", "done", "fatal", "media_expired"]);
const liveStates = new Set(["joining_call", "in_waiting_room", "in_call_not_recording", "in_call_recording"]);

// The API can include both recording and permission events. A permission notification is not evidence that the bot stopped recording or left.
export function hasDeparted(changes: BotStatusChange[]) {
  let exit = -Infinity, active = -Infinity;
  for (const change of changes) {
    if (exits.has(change.code)) exit = Math.max(exit, instant(change.created_at));
    if (liveStates.has(change.code)) active = Math.max(active, instant(change.created_at));
  }
  return exit !== -Infinity && exit >= active;
}

function inspect(bot: ListedBot, now: number, leave: ReturnType<typeof automaticLeave>) {
  const history = [...bot.status_changes].sort((a,b) => instant(a.created_at) - instant(b.created_at));
  const last = history.findLast(c => c.code !== "recording_permission_allowed") ?? history.at(-1);
  const state = last?.code ?? "unknown";
  const since = last ? Date.parse(last.created_at) : bot.joinAt;
  const seconds = since === null ? null : Math.floor((now - since) / 1000);
  const departed = hasDeparted(history);
  const finished = departed && history.some(c => ["fatal","done","media_expired"].includes(c.code));
  const scheduled = !departed && (state === "ready" || state === "unknown") && bot.joinAt !== null && bot.joinAt > now;
  const group = finished ? "finished" : departed ? "processing" : scheduled ? "scheduled"
    : liveStates.has(state) || state.startsWith("recording_permission_") ? "active" : "unknown";
  // These are investigation thresholds, not cancellation timers. Old or external bots may have a different automatic_leave policy. Only Recall controls departure.
  const thresholds: Record<string, number> = {
    ready: 120, joining_call: 120, in_waiting_room: leave.waiting_room_timeout + 30,
    in_call_not_recording: leave.in_call_not_recording_timeout + 30,
    in_call_recording: leave.in_call_recording_timeout + 30, recording_permission_denied: 60,
    recording_permission_allowed: 120, call_ended: 300, recording_done: 300,
  };
  const alerts: string[] = [];
  if (group === "unknown") alerts.push("Unconfirmed bot state");
  if (!scheduled && !finished && seconds !== null && seconds >= thresholds[state]) {
    alerts.push("State exceeds review threshold");
  }
  return { botId: bot.id, state, group, secondsInState: seconds === null ? null : Math.max(0, seconds), alerts };
}

export function localCapacity(directory: string, now = Date.now()) {
  const limits = botLimits();
  const leave = automaticLeave();
  return transaction(directory, db => {
    const totals = db.prepare(`SELECT count(botId) AS confirmedBots, count(*) AS reservations,
      count(*) FILTER (WHERE startedAt>?) AS startsLastMinute FROM sessions`).get(now - 60_000)!;
    // Short owner references help an operator group hot accounts. They are for display only. Admission uses the full keys and never trusts these prefixes.
    const open = db.prepare(`SELECT s.meetingId,s.sessionId,s.botId,s.phase,s.startedAt,
      substr(s.customerKey,1,12) AS customerRef, substr(s.actorKey,1,12) AS actorRef,
      count(*) OVER (PARTITION BY s.customerKey) AS customerSlots,
      count(*) OVER (PARTITION BY s.actorKey) AS userSlots,
      CASE WHEN t.leaveKey IS NOT NULL THEN t.requestedAt END AS leaveAt
      FROM sessions s LEFT JOIN stops t ON t.botId=s.botId
      WHERE s.released=0 AND s.phase<>'rejected' ORDER BY s.startedAt`).all();
    // The watcher reads verified webhook history from SQLite. Only the explicit workspace snapshot calls List Bots.
    const history = db.prepare("SELECT event,updatedAt FROM events WHERE botId=? AND event LIKE 'bot.%' AND updatedAt IS NOT NULL");
    const held = open.map(s => {
      const alerts: string[] = [];
      if (s.leaveAt && now - Number(s.leaveAt) > 60_000) alerts.push("Leave unconfirmed for over one minute");
      if (!s.botId && now - Number(s.startedAt) > 60_000) alerts.push("Unresolved dispatch holds capacity");
      if (Number(s.customerSlots) >= limits.customer) alerts.push("Customer concurrency limit reached");
      if (Number(s.userSlots) >= limits.user) alerts.push("User concurrency limit reached");
      let status = "unknown";
      if (typeof s.botId === "string") {
        const changes = history.all(s.botId).map(e => ({
          code: String(e.event).slice(4), created_at: String(e.updatedAt), sub_code: null,
        }));
        const observed = inspect({ id:s.botId, joinAt:null, status_changes:changes }, now, leave);
        status = observed.state;
        if (changes.length) alerts.push(...observed.alerts);
        else if (now - Number(s.startedAt) > 120_000) alerts.push("No bot webhook received. Check the endpoint and bot:get");
      }
      return { botId: s.botId, meetingId: s.meetingId, sessionId: s.sessionId, phase: s.phase, status,
        customerRef: s.customerRef, actorRef: s.actorRef, customerSlots: s.customerSlots, userSlots: s.userSlots, alerts };
    });
    return { limits, confirmedBots: Number(totals.confirmedBots), reservations: Number(totals.reservations),
      startsLastMinute: Number(totals.startsLastMinute), occupied: held.length,
      available: Math.max(0, limits.app - held.length), held };
  });
}

function failure(error: unknown) {
  return error instanceof RecallHttpError ? "HTTP " + error.status : "Unavailable or invalid provider response";
}

export async function operations(directory: string, now = Date.now()) {
  const leave = automaticLeave();
  // Keep the local capacity report useful during outages. Missing data is never reported as zero usage or proof that an unlisted bot has finished.
  const [inventory, usage] = await Promise.allSettled([workspaceBots(), usageSeconds()]);
  const warnings: string[] = [];
  const list = inventory.status === "fulfilled" ? inventory.value : null;
  if (inventory.status === "rejected") warnings.push("List Bots: " + failure(inventory.reason));
  if (usage.status === "rejected") warnings.push("Get Usage: " + failure(usage.reason));
  if (list?.partial) warnings.push("Incomplete inventory. Displayed counts are a lower bound.");
  const rows = list?.bots.map(bot => inspect(bot, now, leave)) ?? [];
  const ended = rows.filter(row => row.group === "finished" || row.group === "processing");
  if (ended.length) transaction(directory, db => {
    for (const row of ended) releaseBot(db, row.botId);
  });
  const local = localCapacity(directory, now);
  const watching = rows.filter(r => r.group !== "finished");
  const seen = new Set(watching.map(r => r.botId));
  for (const slot of local.held) {
    if (slot.botId && list && !list.partial && !seen.has(String(slot.botId))) {
      slot.alerts.push("Missing from open inventory. Verify with bot:get before releasing capacity");
    }
  }
  if (local.available === 0) warnings.push("Application concurrency limit reached");
  if (local.startsLastMinute >= local.limits.startsPerMinute) warnings.push("Application start rate reached");
  if (list && watching.filter(r => r.group === "active").length > local.limits.app) {
    warnings.push("Workspace activity exceeds the local application limit. Check external dispatchers");
  }
  const count = (group: string) => list ? watching.filter(r => r.group === group).length : null;
  return {
    checkedAt: new Date(now).toISOString(),
    needsAttention: !!warnings.length || [...watching, ...local.held].some(row => row.alerts.length > 0),
    warnings,
    workspace: {
      totalBots: list?.total ?? null, active: count("active"), scheduled: count("scheduled"),
      processing: count("processing"), unknown: count("unknown"),
      reportedSeconds: usage.status === "fulfilled" ? usage.value : null,
      reportedMinutes: usage.status === "fulfilled" ? Number((usage.value / 60).toFixed(2)) : null,
      bots: watching,
    },
    local,
  };
}