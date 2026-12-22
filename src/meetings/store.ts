/** One local workspace. Transactions here never wait on network I/O. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { isUuid, validTimestamp } from "../recall/bots.ts";

export const hash = (parts: unknown) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const replayWindow = 55 * 60_000;

export interface Session {
  seq: number;
  scope: string;
  meetingId: string;
  sessionId: string;
  botId: string | null;
  operationKey: string;
  startedAt: number;
  replacements: number;
  recoverable: number;
  fingerprint: string | null;
  phase: "pending" | "confirmed" | "uncertain" | "retry" | "rejected";
  issue: string | null;
  retryAt: number | null;
  live: number | null;
}

const schema = `
  CREATE TABLE sessions (
    seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, meetingId TEXT NOT NULL,
    sessionId TEXT UNIQUE NOT NULL, botId TEXT UNIQUE, operationKey TEXT UNIQUE NOT NULL,
    startedAt INTEGER NOT NULL, replacements INTEGER NOT NULL CHECK(replacements BETWEEN 0 AND 2),
    recoverable INTEGER NOT NULL, fingerprint TEXT, live INTEGER,
    phase TEXT NOT NULL CHECK(phase IN ('pending','confirmed','uncertain','retry','rejected')),
    issue TEXT, retryAt INTEGER,
    CHECK ((phase='confirmed') = (botId IS NOT NULL))
  ) STRICT;
  CREATE INDEX by_room ON sessions(scope,seq);
  CREATE INDEX by_meeting ON sessions(meetingId,seq);
  CREATE UNIQUE INDEX one_pending ON sessions(scope) WHERE phase IN ('pending','uncertain','retry');
  CREATE TABLE control (singleton INTEGER PRIMARY KEY CHECK(singleton=1), botId TEXT NOT NULL) STRICT;
  CREATE TABLE stops (botId TEXT PRIMARY KEY, requestedAt INTEGER NOT NULL, leaveKey TEXT, accepted INTEGER DEFAULT 0) STRICT;
  CREATE TABLE deliveries (digest TEXT PRIMARY KEY, identity TEXT NOT NULL) STRICT;
  CREATE TABLE events (
    identity TEXT PRIMARY KEY, botId TEXT NOT NULL, event TEXT NOT NULL, updatedAt TEXT,
    receivedAt INTEGER, subCode TEXT, recordingId TEXT, transcriptId TEXT, wordCount INTEGER
  ) STRICT;
  CREATE INDEX by_bot ON events(botId,updatedAt);
  CREATE INDEX by_recording ON events(recordingId) WHERE recordingId IS NOT NULL;
  CREATE INDEX by_transcript ON events(transcriptId) WHERE transcriptId IS NOT NULL;
  CREATE INDEX by_status ON events(event,receivedAt);
  PRAGMA user_version=1;
`;

function files(dir: string) {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function uuid(value: unknown) {
  if (!isUuid(value)) throw new Error("Invalid ID in legacy meeting state. Reconcile with Recall before dispatch.");
  return value.toLowerCase();
}

// One transactional import. Leave the previous files untouched for rollback. No guessed replay of a pending operation whose original payload is unknown.
function migrate(db: DatabaseSync, directory: string) {
  db.exec(schema);
  const calls = join(directory, "calls");
  for (const scope of files(calls)) {
    if (!/^[a-f0-9]{64}$/.test(scope)) continue;
    const folder = join(calls, scope);
    const names = files(folder);
    const attempts = names.filter(n => /^\d+\.json$/.test(n)).map(n => parseInt(n, 10)).sort((a,b) => a-b);
    if (names.some(n => /^\d+\.id$/.test(n) && !names.includes(n.replace(".id", ".json")))) {
      throw new Error("Missing legacy operation. Reconcile the bot before dispatch.");
    }
    for (const [i, n] of attempts.entries()) {
      const entry = JSON.parse(readFileSync(join(folder, n + ".json"), "utf8"));
      const idPath = join(folder, n + ".id");
      const bot = existsSync(idPath) ? uuid(readFileSync(idPath, "utf8").trim()) : null;
      if (n !== i + 1 || (!bot && n !== attempts.length) || !Number.isSafeInteger(entry.startedAt)) {
        throw new Error("Incomplete legacy meeting history. Reconcile with Recall before dispatch.");
      }
      db.prepare(`INSERT INTO sessions(scope,meetingId,sessionId,botId,operationKey,startedAt,
        replacements,recoverable,phase) VALUES(?,?,?,?,?,?,?,?,?)`).run(
        scope, uuid(entry.meetingId ?? randomUUID()), randomUUID(), bot, uuid(entry.key), entry.startedAt,
        entry.replacements ?? 0, 0, bot ? "confirmed" : "uncertain");
    }
  }
  const last = join(directory, "last-bot-id");
  if (existsSync(last)) selectBot(db, uuid(readFileSync(last, "utf8").trim()));
  for (const id of files(join(directory, "stopped")).filter(isUuid)) markStopped(db, id.toLowerCase());
  const events = join(directory, "events");
  for (const bot of files(events).filter(isUuid)) {
    for (const channel of ["dashboard", "live"]) {
      const folder = join(events, bot, channel);
      for (const file of files(folder).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
        const e = JSON.parse(readFileSync(join(folder, file), "utf8"));
        if (uuid(e.botId) !== bot || e.channel !== channel || !/^(bot|recording|transcript)\.[a-z_]+$/.test(e.event) ||
            (channel === "dashboard" && (typeof e.updatedAt !== "string" || !validTimestamp(e.updatedAt))) ||
            (channel === "live" && (e.event !== "transcript.data" || !Number.isSafeInteger(e.wordCount)))) {
          throw new Error("Invalid legacy event summary.");
        }
        const digest = file.slice(0, -5);
        const identity = channel === "dashboard" ? statusIdentity(e) : digest;
        db.prepare("INSERT INTO deliveries VALUES (?,?)").run(digest, identity);
        db.prepare(`INSERT OR IGNORE INTO events(identity,botId,event,updatedAt,subCode,recordingId,transcriptId,wordCount)
          VALUES (?,?,?,?,?,?,?,?)`).run(identity, bot, e.event, e.updatedAt ?? null, e.subCode ?? null,
          e.recordingId ? uuid(e.recordingId) : null, e.transcriptId ? uuid(e.transcriptId) : null, e.wordCount ?? null);
      }
    }
  }
}

export function statusIdentity(e: { botId: string; event: string; updatedAt: string; subCode: string | null;
  recordingId?: string; transcriptId?: string }) {
  return hash([e.botId, e.recordingId, e.transcriptId, e.event, instant(e.updatedAt), e.subCode]);
}

// Recall sends fractional seconds with microsecond precision. Preserve ordering within a millisecond.
export function instant(value: string) {
  const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
  return Date.parse(value) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
}

// For multiple servers, replace local SQLite with a shared transactional database such as PostgreSQL. Preserve unique constraints for sessions, bots and webhook events.
export function transaction<T>(directory: string, work: (db: DatabaseSync) => T): T {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, "meetings.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const version = db.prepare("PRAGMA user_version").get()!.user_version;
    if (version === 0) migrate(db, directory);
    else if (version !== 1 && version !== 2) throw new Error("Unexpected meetings database version.");
    if (version !== 2) {
      // V1 did not retain separate owner IDs. Count unassigned open sessions conservatively until a terminal webhook or a provider lookup identifies departure.
      db.exec(`
        ALTER TABLE sessions ADD COLUMN customerKey TEXT;
        ALTER TABLE sessions ADD COLUMN actorKey TEXT;
        ALTER TABLE sessions ADD COLUMN released INTEGER NOT NULL DEFAULT 0 CHECK(released IN (0,1));
        CREATE INDEX occupied ON sessions(customerKey,actorKey) WHERE released=0 AND phase<>'rejected';
        CREATE INDEX starts ON sessions(startedAt,actorKey);
        UPDATE sessions SET released=1 WHERE botId IS NOT NULL AND (
          EXISTS (SELECT 1 FROM events e WHERE e.botId=sessions.botId
            AND event IN ('bot.call_ended','bot.fatal','bot.done')) OR
          EXISTS (SELECT 1 FROM sessions newer WHERE newer.scope=sessions.scope AND newer.seq>sessions.seq)
        );
        PRAGMA user_version=2;
      `);
    }
    const result = work(db);
    if (result instanceof Promise) throw new Error("Do not await inside a meeting transaction.");
    db.exec("COMMIT");
    return result;
  } finally {
    // Closing also rolls back a transaction interrupted by an exception.
    db.close();
  }
}

// A separate SQLite write lock per room spans the remote check and dispatch. OS locks release on process exit. Other rooms and inbound events keep working.
export async function withRoomLock<T>(directory: string, scope: string, work: () => Promise<T>) {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error("Invalid room key.");
  const locks = join(directory, "locks");
  mkdirSync(locks, { recursive: true });
  // For multiple servers, replace this file lock with a shared lock keyed by scope. Hold it through the provider check and dispatch so two workers cannot send competing bots.
  const lock = new DatabaseSync(join(locks, scope + ".sqlite"));
  try {
    const deadline = performance.now() + 12_000;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        if (performance.now() >= deadline) throw new Error("Room is busy. Check meeting:status before retrying.");
        await wait(40);
      }
    }
    return await work();
  } finally {
    lock.close();
  }
}

export function latest(db: DatabaseSync, scope: string) {
  return db.prepare("SELECT * FROM sessions WHERE scope=? ORDER BY seq DESC LIMIT 1").get(scope) as unknown as Session | undefined;
}

export function selectBot(db: DatabaseSync, id: string) {
  db.prepare("INSERT OR REPLACE INTO control VALUES(1,?)").run(id);
}

export function selectedBot(db: DatabaseSync) {
  const id = db.prepare("SELECT botId FROM control").get()?.botId;
  if (!isUuid(id)) throw new Error("Cannot read a saved bot ID. Supply a bot UUID.");
  return id;
}

export function markStopped(db: DatabaseSync, botId: string) {
  db.prepare("INSERT OR IGNORE INTO stops(botId,requestedAt) VALUES(?,?)").run(botId, Date.now());
}