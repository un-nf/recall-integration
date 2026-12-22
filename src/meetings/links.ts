import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./store.ts";

// One opaque record in the host application. Keep names, URLs, credentials and transcript text out of these identifiers.
export interface Reference {
  customerId: string;
  type: string;
  id: string;
}

export class MeetingInputError extends Error {}

export function identifier(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.trim() !== value || value.length > 256 || /[\u0000-\u001f]/.test(value)) {
    throw new MeetingInputError("Supply a valid application identifier.");
  }
}

export function referenceOf(value: Reference): Reference {
  identifier(value?.customerId);
  identifier(value.type);
  identifier(value.id);
  return { customerId: value.customerId, type: value.type, id: value.id };
}

export function initializeLinks(directory: string) {
  transaction(directory, db => db.exec(`
    CREATE TABLE IF NOT EXISTS meeting_links (
      meetingId TEXT PRIMARY KEY, customerId TEXT NOT NULL, recordType TEXT NOT NULL, recordId TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_record ON meeting_links(customerId,recordType,recordId);
  `));
}

// Bind once, in the same transaction as the first reservation. A second session can never move the occurrence to a different record.
export function bindMeeting(db: DatabaseSync, meetingId: string, reference: Reference) {
  const { customerId, type, id } = referenceOf(reference);
  db.prepare("INSERT OR IGNORE INTO meeting_links VALUES(?,?,?,?)").run(meetingId, customerId, type, id);
  requireLink(db, meetingId, reference);
}

export function requireLink(db: DatabaseSync, meetingId: string, reference: Reference) {
  const { customerId, type, id } = referenceOf(reference);
  if (!db.prepare("SELECT 1 FROM meeting_links WHERE meetingId=? AND customerId=? AND recordType=? AND recordId=?")
    .get(meetingId, customerId, type, id)) throw new MeetingInputError("Meeting belongs to a different record.");
}

export function listSessions(directory: string, reference: Reference) {
  const { customerId, type, id } = referenceOf(reference);
  return transaction(directory, db => db.prepare(`
    SELECT s.meetingId,s.sessionId,s.startedAt,s.phase,s.released,s.botId,coalesce(t.accepted,0) AS leaving
    FROM meeting_links j JOIN sessions s USING(meetingId) LEFT JOIN stops t ON t.botId=s.botId
    WHERE j.customerId=? AND j.recordType=? AND j.recordId=? ORDER BY s.seq DESC`).all(customerId, type, id).map(r => ({
      meetingId: String(r.meetingId), sessionId: String(r.sessionId), startedAt: Number(r.startedAt),
      phase: String(r.phase), closed: !!r.released || r.phase === "rejected",
      botId: r.botId ? String(r.botId) : null, leaving: !!r.leaving,
    })));
}

export function lookup(directory: string, botId: string) {
  const row = transaction(directory, db => db.prepare(`
    SELECT s.meetingId,s.sessionId,j.customerId,j.recordType,j.recordId FROM sessions s
    JOIN meeting_links j USING(meetingId) WHERE s.botId=?`).get(botId));
  if (!row) return;
  return { meetingId: String(row.meetingId), sessionId: String(row.sessionId), botId,
    reference: { customerId: String(row.customerId), type: String(row.recordType), id: String(row.recordId) } };
}