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

test("parallel retries of a signed delivery produce one record", async () => {
  const body = payload("recording.failed");
  const headers = signed(body);
  const codes = await Promise.all([send(dashboard, body, headers), send(dashboard, body, headers)]);
  assert.deepEqual(codes.sort(), [202, 204]);
  assert.equal(transaction(directory, db => db.prepare("SELECT * FROM events").all()).length, 1);
});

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

test("legacy Svix authentication applies only to the dashboard", async () => {
  const status = payload("bot.done");
  const speech = payload("transcript.data");
  process.env.RECALL_SVIX_WEBHOOK_SECRET = "whsec_" + legacy.toString("base64");
  assert.equal(await send(dashboard, status, signed(status, 0, legacy, "svix")), 202);
  assert.equal(await send(dashboard, status), 401);
  assert.equal(await send(live, speech, signed(speech, 0, legacy, "svix")), 401);
  assert.equal(await send(live, speech), 202);
});

test("missing webhook configuration fails closed while health stays public", async () => {
  delete process.env.RECALL_WORKSPACE_VERIFICATION_SECRET;
  assert.equal(await send(dashboard, payload("bot.done")), 503);
  assert.equal(await send(live, payload("transcript.data")), 503);
  assert.equal((await fetch(origin + "/health")).status, 200);
  assert.equal((await fetch(origin + dashboard)).status, 404);
});