/** Host policy. These are sample product limits, independent of Recall's workspace quota. All writers for one workspace must share this database and the same policy. */
import type { DatabaseSync } from "node:sqlite";
import type { MeetingRequest } from "./dispatch.ts";
import { hash } from "./store.ts";

function integer(name: string, fallback: number, min = 0) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > 2_147_483_647) {
    throw new Error(`Set ${name} to a whole number between ${min} and 2147483647.`);
  }
  return value;
}

export function botLimits() {
  return {
    // Zero pauses new reservations. Existing calls can still be viewed and stopped.
    app: integer("BOT_MAX_ACTIVE", 5),
    customer: integer("BOT_MAX_ACTIVE_PER_CUSTOMER", 3),
    user: integer("BOT_MAX_ACTIVE_PER_USER", 2),
    startsPerMinute: integer("BOT_MAX_STARTS_PER_MINUTE", 10),
    userStartsPerMinute: integer("BOT_MAX_STARTS_PER_USER_PER_MINUTE", 5),
  };
}

// Recall enforces these clocks remotely, even when the webhook server is offline. Keep its defaults for everyone-left, silence, permission denial and bot detection. Tune the recording cap for long workshops before sending a bot. All values are seconds.
export function automaticLeave() {
  return {
    waiting_room_timeout: integer("BOT_WAITING_ROOM_SECONDS", 300, 1),
    noone_joined_timeout: integer("BOT_EMPTY_ROOM_SECONDS", 300, 1),
    in_call_not_recording_timeout: integer("BOT_NOT_RECORDING_SECONDS", 300, 1),
    in_call_recording_timeout: integer("BOT_RECORDING_SECONDS", 7200, 1),
  };
}

export class CapacityError extends Error {
  constructor(rule: string) {
    super(`Bot limit reached (${rule}). Run npm run bots:status before retrying.`);
    this.name = "CapacityError";
  }
}

// SQLite uses BEGIN IMMEDIATE to serialize the capacity check and session insert. On a shared database, lock the relevant quota rows or use a serializable transaction to prevent concurrent overbooking.
export function checkCapacity(db: DatabaseSync, request: MeetingRequest, now: number) {
  const limits = botLimits();
  const customerKey = hash([request.customerId.trim()]);
  // Derive actorId from a signed-in user or stable service account. Older hosts without users share one conservative per-user allowance within each customer.
  const actor = request.actorId;
  if (actor !== undefined && (typeof actor !== "string" || !actor.trim())) throw new Error("Invalid actor ID.");
  const actorKey = hash([customerKey, actor?.trim() ?? null]);
  const active = db.prepare(`SELECT count(*) AS total,
    count(*) FILTER (WHERE customerKey=? OR customerKey IS NULL) AS customer,
    count(*) FILTER (WHERE actorKey=? OR actorKey IS NULL) AS actor
    FROM sessions WHERE released=0 AND phase<>'rejected'`).get(customerKey, actorKey)!;
  if (Number(active.total) >= limits.app) throw new CapacityError("application concurrency");
  if (Number(active.customer) >= limits.customer) throw new CapacityError("customer concurrency");
  if (Number(active.actor) >= limits.user) throw new CapacityError("user concurrency");

  // Count rejected attempts too. Reusing an active bot or retrying the same idempotency key does not create a new row and cannot consume another slot.
  const recent = db.prepare(`SELECT count(*) AS total,
    count(*) FILTER (WHERE actorKey=? OR actorKey IS NULL) AS actor
    FROM sessions WHERE startedAt>?`).get(actorKey, now - 60_000)!;
  if (Number(recent.total) >= limits.startsPerMinute) throw new CapacityError("starts per minute");
  if (Number(recent.actor) >= limits.userStartsPerMinute) throw new CapacityError("user starts per minute");
  return { customerKey, actorKey };
}

// An accepted leave request or a quiet webhook stream is insufficient evidence. Release only after observing a terminal state for the exact bot.
export function releaseBot(db: DatabaseSync, botId: string) {
  db.prepare("UPDATE sessions SET released=1 WHERE botId=? AND released=0").run(botId.toLowerCase());
}