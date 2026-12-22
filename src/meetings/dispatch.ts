/** A room is reusable. One occurrence can own several bot sessions. */
import { bindMeeting, requireLink, type Reference } from "./links.ts";
import { randomUUID } from "node:crypto";
import { getRecallConfig, liveRecordingConfig } from "../config.ts";
import { createBot, getBot, isUuid, parseMeetingUrl } from "../recall/bots.ts";
import { automaticLeave, checkCapacity, releaseBot } from "./limits.ts";
import { RecallHttpError } from "../recall/client.ts";
import { hasDeparted } from "./operations.ts";
import { hash, latest, replayWindow, selectBot, transaction, withRoomLock, type Session } from "./store.ts";

export interface MeetingRequest {
  /** Derive these from the authenticated account. Never trust IDs posted by a browser. */
  customerId: string;
  actorId?: string;
  assistantId: string;
  meetingUrl: string;
  /** Host-issued occurrence UUID, stable across joins. Omit for an ad hoc call. */
  meetingId?: string;
  /** Supply the same session UUID to replay a specific join after it has ended. */
  sessionId?: string;
  /** Set only for an explicit continuation of the latest known appointment. For a recurring series, issue a fresh meetingId for EACH calendar occurrence. Reuse the occurrence ID on rejoin, changing only the sessionId. Never use the calendar series ID or a time gap to guess that two calls are one. */
  rejoinOnly?: boolean;
  /** Set by the application integration on a new occurrence. CLI calls can run without a host record. */
  record?: Pick<Reference, "type" | "id">;
  /** Application capture preferences form part of the immutable dispatch fingerprint. */
  capture?: { video: boolean; hours: 24 | 168 };
}

// Customize only for platforms with a documented, stable room identifier. Changing these rules changes the storage key. Migrate active reservations before deploying new rules or an old room could be treated as unoccupied.
function roomIdentity(url: URL): string {
  // These platforms put the room ID in the path. Admission and account parameters can differ between people joining the same room.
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

// Replace this adapter with your host's authenticated account model. Use the same assistant ID for reps sharing a coach. A different assistant ID authorizes an independent bot in the room and consumes its own capacity.
export function demoRequest(meetingUrl: string): MeetingRequest {
  return { customerId: "demo-customer", actorId: "demo-user", assistantId: "sales-coach", meetingUrl };
}

export function roomScope(request: MeetingRequest) {
  const { region } = getRecallConfig();
  const { customerId, assistantId, meetingUrl } = request;
  if (typeof customerId !== "string" || !customerId.trim() ||
      typeof assistantId !== "string" || !assistantId.trim()) throw new Error("Customer and assistant IDs are required.");
  // Keep actorId OUT of this key. Two colleagues asking for the same assistant share one bot. Its first requester owns the reservation for quota purposes.
  return hash([region, customerId.trim(), assistantId.trim(), roomIdentity(parseMeetingUrl(meetingUrl))]);
}

function plan(request: MeetingRequest) {
  const meetingUrl = parseMeetingUrl(request.meetingUrl).href;
  const recordingConfig = liveRecordingConfig();
  if (request.capture) {
    if (!recordingConfig || typeof request.capture.video !== "boolean" || ![24,168].includes(request.capture.hours)) {
      throw new Error("Invalid post-call capture settings.");
    }
    recordingConfig.video_mixed_mp4 = request.capture.video ? {} : null;
    recordingConfig.retention = { type: "timed", hours: request.capture.hours };
  }
  const botName = "Recall Test Recorder";
  const recoverable = Number(process.env.RECALL_AUTO_RECOVERY === "true");
  const leave = automaticLeave();
  const fingerprint = hash([meetingUrl, recordingConfig, botName, recoverable, getRecallConfig().apiKey, leave]);
  return { meetingUrl, recordingConfig, botName, recoverable, leave, fingerprint };
}

function result(row: Session, reused: boolean) {
  if (!row.botId) throw new Error("Bot is unconfirmed.");
  return { id: row.botId, meetingId: row.meetingId, sessionId: row.sessionId, reused };
}

export async function dispatchBot(directory: string, request: MeetingRequest, selectForCli = false) {
  const scope = roomScope(request);
  if ((request.meetingId !== undefined && !isUuid(request.meetingId)) ||
      (request.sessionId !== undefined && !isUuid(request.sessionId)) ||
      (request.rejoinOnly && !request.meetingId)) throw new Error("Supply a valid meeting or session UUID.");
  const requested = request.meetingId?.toLowerCase();
  const sessionId = request.sessionId?.toLowerCase();

  // Two callers can observe the same ended session. Only the first may advance it, even when the provider immediately reports the next bot as terminal.
  const observed = transaction(directory, db => latest(db, scope));
  return withRoomLock(directory, scope, async () => {
    const cfg = plan(request);
    // Resolve retries inside the room lock so simultaneous requests for one session share an occurrence, even before the first caller gets its response.
    const { current, existing, replay, meetingId } = transaction(directory, db => {
      const replay = sessionId ? db.prepare("SELECT * FROM sessions WHERE sessionId=?").get(sessionId) as unknown as Session | undefined : undefined;
      const existing = requested && db.prepare("SELECT scope FROM sessions WHERE meetingId=? LIMIT 1").get(requested);
      const meetingId = requested ?? (request.record ? replay?.meetingId ?? randomUUID() : undefined);
      if (request.record && meetingId && (existing || replay)) {
        requireLink(db, meetingId, { ...request.record, customerId: request.customerId });
      }
      return { current: latest(db, scope), existing, replay, meetingId };
    });
    if (replay) {
      if (replay.scope !== scope || (meetingId && replay.meetingId !== meetingId) || replay.fingerprint !== cfg.fingerprint) {
        throw new Error("Session already belongs to another request.");
      }
      if (replay.botId) return result(replay, true);
      if (replay.phase === "rejected") throw new Error("Session was rejected. Correct the request and use a new session ID.");
    }
    if (current && !current.botId && current.sessionId !== observed?.sessionId) {
      throw new Error("Another caller already attempted this join. Check meeting:status.");
    }
    if (request.rejoinOnly && !existing) throw new Error("Unknown meeting. Use an existing meeting ID to rejoin.");
    if (existing && (existing.scope !== scope || meetingId !== current?.meetingId)) {
      throw new Error("Cannot reopen an older meeting or a meeting from a different room or customer.");
    }
    if (current?.botId) {
      if (observed?.sessionId !== current.sessionId || !observed.botId) {
        if (meetingId && meetingId !== current.meetingId) throw new Error("Another meeting started while waiting.");
        if (sessionId && sessionId !== current.sessionId) throw new Error("Another session started while waiting.");
        if (selectForCli) transaction(directory, db => selectBot(db, current.botId!));
        return result(current, true);
      }
      const bot = await getBot(current.botId);
      if (!hasDeparted(bot.status_changes)) {
        if (meetingId && meetingId !== current.meetingId) throw new Error("Another meeting is active in this room.");
        if (sessionId && sessionId !== current.sessionId) throw new Error("Another session is active in this room.");
        if (selectForCli) transaction(directory, db => selectBot(db, current.botId!));
        return result(current, true);
      }
      transaction(directory, db => releaseBot(db, bot.id));
    } else if (current && current.phase !== "rejected") {
      if ((meetingId && current.meetingId !== meetingId) || (sessionId && current.sessionId !== sessionId)) {
        throw new Error("Another create is unresolved. Check meeting:status.");
      }
      if (current.replacements && transaction(directory, db => db.prepare(`SELECT 1 FROM sessions s JOIN stops t
        ON s.botId=t.botId WHERE s.meetingId=? AND s.seq=(SELECT max(seq) FROM sessions WHERE meetingId=? AND seq<?)`)
        .get(current.meetingId, current.meetingId, current.seq))) {
        throw new Error("A stop was recorded during replacement. Reconcile with Recall before another join.");
      }
      return send(directory, current, cfg, selectForCli);
    }
    // We reach this point only after ruling out an active or ambiguous join. Omit meetingId for a fresh ad hoc appointment. Use rejoinOnly with the existing meeting ID when a bot left during the same conversation.
    return startSession(directory, scope, { ...request, meetingId }, selectForCli);
  });
}

// Caller holds the per-room lock. Commit the reservation BEFORE making a paid request.
export async function startSession(directory: string, scope: string, request: MeetingRequest,
    selectForCli: boolean, previous?: Session) {
  const cfg = plan(request);
  if (previous && previous.fingerprint !== cfg.fingerprint) throw new Error("Recovery settings changed.");
  const meeting = previous?.meetingId ?? request.meetingId?.toLowerCase() ?? randomUUID();
  const session = request.sessionId?.toLowerCase() ?? randomUUID();
  const entry = transaction(directory, db => {
    if (db.prepare("SELECT 1 FROM sessions WHERE meetingId=? AND scope<>?").get(meeting, scope)) {
      throw new Error("Meeting ID already belongs to another room.");
    }
    if (previous && (latest(db, scope)?.sessionId !== previous.sessionId ||
        db.prepare("SELECT 1 FROM stops WHERE botId=?").get(previous.botId) ||
        db.prepare("SELECT 1 FROM control WHERE botId=?").get(previous.botId) === undefined)) {
      throw new Error("Recovery is no longer current.");
    }
    // Manual joins, rejoins and automatic replacements share this one admission point. Do not separate the count and insert into different transactions.
    const now = Date.now();
    if (previous?.botId) releaseBot(db, previous.botId);
    const owner = checkCapacity(db, request, now);
    db.prepare(`INSERT INTO sessions(scope,meetingId,sessionId,operationKey,startedAt,replacements,
      recoverable,fingerprint,live,customerKey,actorKey,phase) VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(
      scope, meeting, session, randomUUID(), now, previous ? previous.replacements + 1 : 0,
      cfg.recoverable, cfg.fingerprint, Number(!!cfg.recordingConfig), owner.customerKey, owner.actorKey);
    if (request.record) bindMeeting(db, meeting, { customerId: request.customerId, type: request.record.type, id: request.record.id });
    return latest(db, scope)!;
  });
  return send(directory, entry, cfg, selectForCli, previous?.botId, true);
}

async function send(directory: string, row: Session, cfg: ReturnType<typeof plan>, selectForCli: boolean,
    replaceSelected?: string | null, fresh = false) {
  const age = Date.now() - row.startedAt;
  if (age < 0 || age >= replayWindow) {
    throw new Error("Unconfirmed create outside the safe retry window. Check Recall Explorer first.");
  }
  if (row.fingerprint !== cfg.fingerprint) {
    throw new Error("Pending request settings changed or are unknown. Restore the original settings or reconcile with Recall.");
  }
  if (row.retryAt && row.retryAt > Date.now()) throw new Error("Retry-After is still in effect. Check meeting:status.");
  const bot = await createBot({
    meetingUrl: cfg.meetingUrl, recordingConfig: cfg.recordingConfig, botName: cfg.botName,
    automaticLeave: cfg.leave, idempotencyKey: row.operationKey, metadata: { meeting_id: row.meetingId, session_id: row.sessionId },
  }).then(created => {
    const association = created.association;
    if (association && (association.meetingId !== row.meetingId ||
        (association.sessionId && association.sessionId !== row.sessionId))) {
      throw new Error("Recall returned a different meeting or session. Check Recall Explorer.");
    }
    return created;
  }).catch((error: unknown) => {
    const http = error instanceof RecallHttpError ? error : undefined;
    const status = http?.status;
    // A later authorization error cannot disprove an earlier lost response.
    const phase = fresh && http && !http.priorAttempt && status && [400, 401, 403, 404, 422].includes(status) ? "rejected"
      : http?.retryAfterMs !== undefined || (status && [429,507].includes(status)) ? "retry" : "uncertain";
    transaction(directory, db => {
      db.prepare("UPDATE sessions SET phase=?, issue=?, retryAt=? WHERE sessionId=? AND botId IS NULL")
        .run(phase, status ? "HTTP " + status : "response unconfirmed",
          http?.retryAfterMs ? Date.now() + http.retryAfterMs : null, row.sessionId);
    });
    throw error;
  });
  return confirm(directory, row, bot.id.toLowerCase(), selectForCli, replaceSelected);
}

function confirm(directory: string, row: Session, id: string, selectForCli: boolean, replaceSelected?: string | null) {
  return transaction(directory, db => {
    const update = db.prepare(`UPDATE sessions SET phase='confirmed',botId=?,issue=NULL,retryAt=NULL
      WHERE sessionId=? AND botId IS NULL`).run(id, row.sessionId);
    if (!update.changes) throw new Error("Session changed before confirmation. Check meeting:status.");
    // A very short call can end before Create Bot returns or reconciliation runs.
    if (db.prepare("SELECT 1 FROM events WHERE botId=? AND event IN ('bot.done','bot.fatal','bot.call_ended')").get(id)) {
      releaseBot(db, id);
    }
    if (replaceSelected) db.prepare("UPDATE control SET botId=? WHERE botId=?").run(id, replaceSelected);
    else if (selectForCli) selectBot(db, id);
    return result({ ...row, botId: id }, false);
  });
}

// Read-only at Recall. Bind an uncertain reservation only to matching provider metadata.
export async function reconcileBot(directory: string, sessionId: string, botId: string) {
  if (!isUuid(sessionId) || !isUuid(botId)) throw new Error("Provide both session and bot UUIDs.");
  const row = transaction(directory, db => db.prepare("SELECT * FROM sessions WHERE sessionId=?")
    .get(sessionId.toLowerCase()) as unknown as Session | undefined);
  if (!row || row.phase === "rejected") throw new Error("No matching unresolved session.");
  return withRoomLock(directory, row.scope, async () => {
    const current = transaction(directory, db => latest(db, row.scope));
    if (current?.sessionId !== row.sessionId) throw new Error("Session is no longer current.");
    if (current.botId === botId.toLowerCase()) return result(current, true);
    if (current.botId) throw new Error("Session already has a different bot.");
    const bot = await getBot(botId);
    if (bot.association?.meetingId !== row.meetingId || bot.association.sessionId !== row.sessionId) {
      throw new Error("Recall metadata does not match this meeting and session. No changes made.");
    }
    return confirm(directory, row, bot.id.toLowerCase(), true);
  });
}