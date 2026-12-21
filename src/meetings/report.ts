/** Derive the view from committed facts. Never apply "last webhook wins". */
import type { DatabaseSync } from "node:sqlite";
import { isUuid } from "../recall/bots.ts";
import { instant, replayWindow, transaction, type Session } from "./store.ts";

interface Fact {
  event: string;
  updatedAt: string;
  receivedAt: number | null;
  subCode: string | null;
  recordingId: string | null;
  transcriptId: string | null;
}

const terminal = new Set(["bot.call_ended","bot.done","bot.fatal","recording.done","recording.failed",
  "transcript.done","transcript.failed"]);
const tieBreak = ["bot.joining_call","bot.in_waiting_room","bot.in_call_not_recording",
  "bot.in_call_recording","bot.call_ended","bot.done","bot.fatal"];

function compare(a: Fact, b: Fact) {
  return instant(a.updatedAt) - instant(b.updatedAt) ||
    tieBreak.indexOf(a.event) - tieBreak.indexOf(b.event) || a.event.localeCompare(b.event);
}

function current(history: Fact[]) {
  const deleted = history.findLast(e => e.event.endsWith(".deleted"));
  return (deleted ?? history.findLast(e => terminal.has(e.event)) ?? history.at(-1))?.event ?? "unknown";
}

function summarize(db: DatabaseSync, row: Session) {
  const { sessionId, botId, startedAt, phase, issue, retryAt, replacements } = row;
  const history = (db.prepare(`SELECT event,updatedAt,receivedAt,subCode,recordingId,transcriptId
    FROM events WHERE botId=? AND updatedAt IS NOT NULL`).all(botId) as unknown as Fact[]).sort(compare);
  const lifecycle = history.filter(f => f.event.startsWith("bot.") && !f.event.includes("permission_"));
  const botStatus = current(lifecycle);
  const stopped = db.prepare("SELECT leaveKey IS NOT NULL AS requested,accepted FROM stops WHERE botId=?").get(botId);
  const recordings = db.prepare(`SELECT DISTINCT recordingId FROM events WHERE botId=? AND recordingId IS NOT NULL
    ORDER BY recordingId`).all(botId).map(({ recordingId }) => {
    const related = history.filter(f => f.recordingId === recordingId);
    const status = current(related.filter(f => f.event.startsWith("recording.")));
    const transcripts = db.prepare(`SELECT transcriptId, count(wordCount) AS deliveries,
      coalesce(sum(wordCount),0) AS words FROM events WHERE recordingId=? AND transcriptId IS NOT NULL
      AND botId=? GROUP BY transcriptId ORDER BY transcriptId`).all(recordingId, botId).map(t => ({
        transcriptId: String(t.transcriptId), deliveries: Number(t.deliveries), words: Number(t.words),
        status: current(related.filter(f => f.transcriptId === t.transcriptId)),
      }));
    return { recordingId, status, transcripts };
  });

  const expired = Date.now() - startedAt >= replayWindow || Date.now() < startedAt;
  const unavailable = (status: string) => status.endsWith(".failed") || status.endsWith(".deleted");
  const failed = history.some(f => f.event === "bot.fatal" || f.event === "bot.recording_permission_denied") ||
    recordings.some(r => unavailable(r.status) || r.transcripts.some(t => unavailable(t.status)));
  const someReady = recordings.some(r => r.status === "recording.done" ||
    r.transcripts.some(t => t.status === "transcript.done"));
  const ready = recordings.length > 0 && recordings.every(r => r.status === "recording.done" &&
    (!row.live || r.transcripts.length > 0) && r.transcripts.every(t => t.status === "transcript.done"));
  let outcome: string;
  if (phase === "rejected") outcome = "rejected";
  else if (!botId) outcome = expired || !row.fingerprint ? "reconcile" : phase;
  else if (failed) outcome = someReady ? "partial" : "failed";
  else if (botStatus === "bot.done" && ready) outcome = "complete";
  else if (terminal.has(botStatus)) outcome = "awaiting_artifacts";
  else outcome = botStatus === "unknown" ? "awaiting_status" : "active";

  return {
    sessionId, botId, startedAt: new Date(startedAt).toISOString(), replacements, phase, issue, outcome,
    retryAt: retryAt ? new Date(retryAt).toISOString() : undefined,
    leave: stopped?.requested ? (stopped.accepted ? "accepted" : "unconfirmed") : undefined,
    botStatus, recordings, history,
  };
}

export function meetingStatus(directory: string, id?: string) {
  if (id !== undefined && !isUuid(id)) throw new Error("Supply a meeting UUID.");
  return transaction(directory, db => {
    const meetingId = id?.toLowerCase() ?? db.prepare("SELECT meetingId FROM sessions ORDER BY seq DESC LIMIT 1")
      .get()?.meetingId;
    if (!isUuid(meetingId)) throw new Error("No saved meetings.");
    const rows = db.prepare("SELECT * FROM sessions WHERE meetingId=? ORDER BY seq").all(meetingId) as unknown as Session[];
    if (!rows.length) throw new Error("Unknown meeting.");
    return { meetingId, sessions: rows.map(row => summarize(db, row)) };
  });
}