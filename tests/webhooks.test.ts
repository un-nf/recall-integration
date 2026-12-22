import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, afterEach } from "node:test";
import type { LiveEvent } from "../src/meetings/events.ts";
import { transaction } from "../src/meetings/store.ts";
import { createApp } from "../src/server.ts";

const original = process.env;
const secret = Buffer.from("synthetic-workspace-key");
const legacy = Buffer.from("synthetic-endpoint-key");
const botId = randomUUID();
const recordingId = randomUUID();
const transcriptId = randomUUID();
const dashboard = "/webhooks/recall";
const live = "/webhooks/transcript";
let directory: string;
let server: ReturnType<typeof createApp>;
let origin: string;
let received: LiveEvent[];

beforeEach(async () => {
  process.env = { ...original, RECALL_WORKSPACE_VERIFICATION_SECRET: "whsec_" + secret.toString("base64") };
  delete process.env.RECALL_SVIX_WEBHOOK_SECRET;
  delete process.env.RECALL_AUTO_RECOVERY;
  directory = await mkdtemp(join(tmpdir(), "recall-http-"));
  received = [];
  server = createApp(directory, event => received.push(event)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  origin = "http://127.0.0.1:" + address.port;
});

afterEach(async () => {
  process.env = original;
  server.close();
  await rm(directory, { recursive: true, force: true });
});

function payload(event: string) {
  return JSON.stringify({
    event,
    data: {
      bot: { id: botId, metadata: { private: "never-store" } },
      recording: { id: recordingId }, transcript: { id: transcriptId },
      data: event === "transcript.data"
        ? { participant: { id: 2, name: "never-store" }, words: [{ text: "never-store" }] }
        : { code: event.split(".")[1], sub_code: null, updated_at: new Date().toISOString() },
    },
  }, null, 2);
}

function signed(body: string, offset = 0, key = secret, prefix = "webhook") {
  const id = "msg_" + randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000) + offset);
  const signature = createHmac("sha256", key).update([id, timestamp, body].join(".")).digest("base64");
  return {
    [prefix + "-id"]: id, [prefix + "-timestamp"]: timestamp,
    [prefix + "-signature"]: "v1,AAAA v1," + signature,
  };
}

async function send(path: string, body: string, headers = signed(body)) {
  return (await fetch(origin + path, { method: "POST", body, headers })).status;
}

// Send terminal events for all three resource types through the real HTTP handler. They share a bot ID but must remain separately queryable so bot shutdown cannot substitute for transcript readiness.
test("signed dashboard events keep bot, recording and transcript statuses distinct", async () => {
  const names = ["bot.in_call_recording", "bot.call_ended", "bot.done", "recording.done", "transcript.done"];
  for (const name of names) assert.equal(await send(dashboard, payload(name)), 202);
  const events = transaction(directory, db => db.prepare("SELECT * FROM events").all());
  assert.deepEqual(events.map(e => e.event).sort(), names.sort());
  const ready = events.find(e => e.event === "transcript.done");
  assert.ok(ready);
  assert.equal(ready.recordingId, recordingId);
  assert.equal(ready.transcriptId, transcriptId);
  assert.doesNotMatch(JSON.stringify(events), /never-store/);
});

// Sign exact bytes, then change a single byte and try the wrong routes. Only the valid request can reach the in-memory speech callback. Check the saved row separately for accidental disclosure of speech or participant details.
test("real-time speech has a separate route and saves no words or names", async () => {
  const body = payload("transcript.data");
  assert.equal(await send(dashboard, body), 422);
  assert.equal(await send(live, payload("transcript.done")), 422);
  const headers = signed(body);
  assert.equal(await send(live, body + " ", headers), 401);
  assert.equal(received.length, 0);
  const before = Date.now();
  assert.equal(await send(live, body, headers), 202);
  assert.equal(await send(live, body, headers), 204);
  assert.equal(received.length, 1);
  const line = received[0].utterance;
  assert.equal(line.speakerId, 2);
  assert.equal(line.speakerName, "never-store");
  assert.equal(line.text, "never-store");
  assert.ok(line.receivedAtMs >= before && line.receivedAtMs <= Date.now());
  const saved = transaction(directory, db => db.prepare("SELECT * FROM events").all());
  assert.equal(saved.length, 1);
  const raw = JSON.stringify(saved);
  assert.equal(saved[0].wordCount, 1);
  assert.equal(saved[0].botId, botId);
  assert.equal(saved[0].recordingId, recordingId);
  assert.equal(saved[0].transcriptId, transcriptId);
  assert.doesNotMatch(raw, /never-store/);
});

// Race two HTTP requests with the same signed message ID. Exactly one should commit a fact and return 202. The loser returns 204 so the provider knows that delivery needs no further retries.
test("parallel retries of a signed delivery produce one record", async () => {
  const body = payload("recording.failed");
  const headers = signed(body);
  const codes = await Promise.all([send(dashboard, body, headers), send(dashboard, body, headers)]);
  assert.deepEqual(codes.sort(), [202, 204]);
  assert.equal(transaction(directory, db => db.prepare("SELECT * FROM events").all()).length, 1);
});

// Each variation intentionally breaks one part of the trust boundary. No signature, invalid clock, bad body, unknown event or oversized request may create an event or trigger recovery.
test("raw body verification rejects missing, stale, future, tampered and wrong signatures", async () => {
  const body = payload("bot.done");
  for (const headers of [{}, signed(body, -600), signed(body, 600), signed(body, 0, legacy),
    signed(JSON.stringify(JSON.parse(body)))]) {
    assert.equal(await send(dashboard, body, headers), 401);
  }
  assert.equal(await send(live, "invalid", {}), 401);
  assert.equal(await send(dashboard, "invalid"), 400);
  assert.equal(await send(dashboard, '{"event":"bot.fatal"}'), 400);
  assert.equal(await send(dashboard, payload("bot.unknown")), 204);
  assert.equal(await send(dashboard, "x".repeat(1024 * 1024 + 1)), 413);
  assert.deepEqual(await readdir(directory), []);
});

// Legacy workspaces sign dashboard events with a different key and header prefix. A valid dashboard signature must never authorize a live transcript on the other endpoint.
test("legacy Svix authentication applies only to the dashboard", async () => {
  const status = payload("bot.done");
  const speech = payload("transcript.data");
  process.env.RECALL_SVIX_WEBHOOK_SECRET = "whsec_" + legacy.toString("base64");
  assert.equal(await send(dashboard, status, signed(status, 0, legacy, "svix")), 202);
  assert.equal(await send(dashboard, status), 401);
  assert.equal(await send(live, speech, signed(speech, 0, legacy, "svix")), 401);
  assert.equal(await send(live, speech), 202);
});

// Simulate a deployment with a missing secret. The process can still answer health checks, but both protected routes must fail closed and tell Recall that delivery did not succeed.
test("missing webhook configuration fails closed while health stays public", async () => {
  delete process.env.RECALL_WORKSPACE_VERIFICATION_SECRET;
  assert.equal(await send(dashboard, payload("bot.done")), 503);
  assert.equal(await send(live, payload("transcript.data")), 503);
  const health = await fetch(origin + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(origin + "/.env")).status, 404);
  assert.equal((await fetch(origin + dashboard)).status, 404);
});

// Reproduce an old bot's delayed webhook arriving mid-call. Age and order are independent. A different bot can have an equally late first status.
test("dashboard logs explain stale, delayed and duplicate deliveries without losing history", async t => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const recent = payload("bot.done");
  assert.equal(await send(dashboard, recent), 202);
  assert.equal(lines[0], `[STATUS] bot=${botId} bot.done`);

  const late = JSON.parse(payload("bot.joining_call"));
  late.data.data.updated_at = new Date(Date.now() - 248_000).toISOString();
  const body = JSON.stringify(late);
  const headers = signed(body);
  assert.equal(await send(dashboard, body, headers), 202);
  assert.ok(lines[1].startsWith(`[STALE] [WARNING] bot=${botId} bot.joining_call`));
  assert.match(lines[1], /superseded by bot.done .*delayed \d+s/);

  // Both an identical delivery and a new message ID for the same fact are duplicates.
  assert.equal(await send(dashboard, body, headers), 204);
  assert.equal(await send(dashboard, body), 204);
  assert.ok(lines[2].startsWith("[DUPLICATE]"));
  assert.equal(lines[3], lines[2]);
  const other = randomUUID();
  late.data.bot.id = other;
  assert.equal(await send(dashboard, JSON.stringify(late)), 202);
  assert.ok(lines[4].startsWith(`[STATUS] [WARNING] bot=${other} bot.joining_call`));
  assert.equal(transaction(directory, db => db.prepare("SELECT count(*) AS n FROM events").get()?.n), 3);
  assert.doesNotMatch(lines.join(" "), /never-store/);
});

// A completed recording does not close a sibling recording or its transcript. Even a fast, out-of-order message can be stale without meriting a delay warning.
test("stale labels are scoped to the exact media resource", async t => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const prior = new Date(Date.now() - 2_000).toISOString();
  assert.equal(await send(dashboard, payload("recording.done")), 202);
  const recording = JSON.parse(payload("recording.processing"));
  recording.data.data.updated_at = prior;
  assert.equal(await send(dashboard, JSON.stringify(recording)), 202);
  assert.match(lines[1], /^\[STALE\] bot=.*recording.processing \| superseded by recording.done$/);
  recording.data.recording.id = randomUUID();
  assert.equal(await send(dashboard, JSON.stringify(recording)), 202);
  assert.match(lines[2], /^\[STATUS\] .*recording.processing$/);
  assert.equal(await send(dashboard, payload("transcript.done")), 202);
  const transcript = JSON.parse(payload("transcript.processing"));
  transcript.data.data.updated_at = prior;
  assert.equal(await send(dashboard, JSON.stringify(transcript)), 202);
  assert.match(lines[4], /^\[STALE\] .*transcript.processing \| superseded by transcript.done$/);
  transcript.data.transcript.id = randomUUID();
  assert.equal(await send(dashboard, JSON.stringify(transcript)), 202);
  assert.match(lines[5], /^\[STATUS\] .*transcript.processing$/);
});

// A repeated speech event should be visible for debugging, but it must never print a second speaker line, the raw text, or the signing headers.
test("duplicate speech logs contain only resource identifiers and event type", async t => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const body = payload("transcript.data");
  const headers = signed(body);
  assert.equal(await send(live, body, headers), 202);
  assert.equal(await send(live, body, headers), 204);
  assert.equal(received.length, 1);
  assert.deepEqual(lines, [
    `[DUPLICATE] bot=${botId.slice(0, 8)} rec=${recordingId.slice(0, 8)} transcript.data`,
  ]);
});