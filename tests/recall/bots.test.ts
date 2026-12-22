import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { getRecallConfig } from "../../src/config.ts";
import { checkAccess, createBot, getBot, leaveBot } from "../../src/recall/bots.ts";
import { transaction, selectedBot } from "../../src/meetings/store.ts";
import { runCommand } from "../../src/recall/cli.ts";
import { RecallHttpError } from "../../src/recall/client.ts";

const id = "0bd42fcb-caf8-4a22-a61d-000000000001";
const meetingUrl = "https://meeting.example.test/room?token=private";
const created = { id, status_changes: [] };
const history = [
  { code: "joining_call", created_at: "2026-12-21T10:00:00Z", sub_code: null },
  { code: "fatal", created_at: "2026-12-21T10:00:12Z", sub_code: "meeting_not_found" },
];

// Never load .env or allow an unmocked request, even on a configured workstation.
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
beforeEach(() => {
  process.env = { ...originalEnv, RECALL_REGION: "eu-central-1", RECALL_API_KEY: "test-key" };
  delete process.env.RECALL_TEST_MEETING_URL;
  // Ignore local operator limits so these fixtures are deterministic on a configured workstation.
  for (const name of Object.keys(process.env)) if (name.startsWith("BOT_")) delete process.env[name];
  delete process.env.RECALL_LIVE_TRANSCRIPTION;
  globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
});

afterEach(() => {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

// Invalid regions and malformed credentials must fail before fetch. The host allowlist keeps credentials confined to the configured Recall region.
test("invalid configuration fails before connecting", async t => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const region of ["", "us-west-2.example.test", "invalid"]) {
    assert.throws(() => getRecallConfig({ RECALL_REGION: region }), /RECALL_REGION/);
  }
  for (const key of ["", "   ", "Token test-key", "bad\r\nheader"]) {
    process.env.RECALL_API_KEY = key;
    await assert.rejects(getBot(id), /RECALL_API_KEY/);
  }
  delete process.env.RECALL_API_KEY;
  await assert.rejects(getBot(id), /RECALL_API_KEY/);
  assert.equal(fetch.mock.callCount(), 0);
});

// Inspect the actual wire request produced by the adapter. Assert the regional URL, token header, translated JSON, redirect policy and timeout, then verify the returned status history.
test("create and retrieve use regional URLs, authenticated JSON and the returned UUID", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    init.method === "POST"
      ? Response.json(created, { status: 201 })
      : Response.json({ id, status_changes: history, meeting_url: meetingUrl }));
  const metadata = { meeting_id: "meeting_001" };
  const bot = await createBot({ meetingUrl, botName: "Test Recorder", metadata });
  assert.deepEqual(bot, created);
  assert.deepEqual(await getBot(bot.id), { id, status_changes: history });

  const [post, get] = fetch.mock.calls.map(call => call.arguments);
  assert.ok(post[1] && get[1]);
  assert.equal(post[0], "https://eu-central-1.recall.ai/api/v1/bot/");
  assert.equal(post[1].method, "POST");
  assert.equal(new Headers(post[1].headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(post[1].body)), {
    meeting_url: meetingUrl, bot_name: "Test Recorder", metadata,
  });
  assert.equal(get[0], `https://eu-central-1.recall.ai/api/v1/bot/${id}/`);
  assert.equal(get[1].method, "GET");
  assert.equal(get[1].body, undefined);
  for (const [, options] of [post, get]) {
    assert.ok(options);
    assert.equal(new Headers(options.headers).get("authorization"), "Token test-key");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
  }
});

// Invalid URLs, oversized fields and malformed IDs should fail locally. Passing an ID must never let a caller change the requested resource path.
test("reject malformed meeting inputs and paths locally", async t => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const url of ["", "not a link", "http://example.test", "https://user:pass@example.test", "https://localhost/meeting", "https://192.0.2.1/room"]) {
    await assert.rejects(createBot({ meetingUrl: url }), /HTTPS meeting URL/);
  }
  await assert.rejects(createBot({ meetingUrl, botName: " " }), /bot name/);
  await assert.rejects(createBot({ meetingUrl, botName: "a".repeat(101) }), /bot name/);
  await assert.rejects(createBot({ meetingUrl, metadata: { key: "x".repeat(501) } }), /metadata/);
  await assert.rejects(getBot("../recording"), /UUID/);
  await assert.rejects(leaveBot("../recording"), /UUID/);
  assert.equal(fetch.mock.callCount(), 0);
});

// The diagnostic command intentionally discards the List Bots response. Confirm it uses a single GET so a setup check cannot dispatch a paid recording bot.
test("the access check reads only the status and never creates a bot", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("private data"));
  assert.equal(await checkAccess(), 200);
  assert.equal(fetch.mock.calls[0].arguments[1]?.method, "GET");
  assert.equal(fetch.mock.calls[0].arguments[0], "https://eu-central-1.recall.ai/api/v1/bot/");
});

// Put a private invitation in every simulated error body. Operators need a useful HTTP status, but provider text must never leak into logs or CLI output.
test("HTTP failures expose a status and safe advice without echoing the body", async t => {
  for (const status of [400, 401, 403, 404, 429, 503]) {
    t.mock.method(globalThis, "fetch", async () => new Response(meetingUrl, { status }));
    await assert.rejects(getBot(id), (error: unknown) => {
      assert.ok(error instanceof RecallHttpError);
      assert.equal(error.status, status);
      assert.ok(!error.message.includes("private"));
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      return true;
    });
  }
});

// Drop every connection and then simulate a timeout. There are two independent logical creates, each with a bounded retry budget and one private key shared by its attempts.
test("network failures stop after three attempts per operation and keep the same key", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error(meetingUrl); });
  await assert.rejects(createBot({ meetingUrl }), /Check connectivity/);
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  await assert.rejects(createBot({ meetingUrl }), /timed out/);
  assert.equal(timeout.mock.calls[0].arguments[0], 10_000);
  assert.equal(fetch.mock.callCount(), 6);
  const keys = fetch.mock.calls.map(call => new Headers(call.arguments[1]?.headers).get("idempotency-key"));
  assert.ok(keys[0]);
  assert.ok(keys[3]);
  assert.notEqual(keys[0], keys[3]);
  assert.deepEqual(keys, [keys[0], keys[0], keys[0], keys[3], keys[3], keys[3]]);
});

// Model a lost response followed by Recall's specific in-progress conflict. Compare every attempt byte for byte so changes to defaults cannot turn a retry into a different request.
test("a lost response and an in-progress conflict replay one logical create", async t => {
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    calls.push(options);
    if (calls.length === 1) throw new Error("Lost response");
    if (calls.length === 2) {
      return new Response("Another request with this Idempotency-Key is being processed.", { status: 409 });
    }
    return Response.json(created, { status: 201 });
  });
  const result = await createBot({ meetingUrl, idempotencyKey: id });
  assert.equal(result.id, id);
  assert.equal(calls.length, 3);
  for (const request of calls) {
    assert.equal(new Headers(request.headers).get("idempotency-key"), id);
    assert.equal(request.body, calls[0].body);
  }
});

// These responses require a correction, investigation or a longer wait. Check the number of HTTP calls so a generic retry loop cannot silently hammer the provider.
test("permanent errors, ordinary conflicts and long retry delays stop immediately", async t => {
  for (const status of [400, 401, 409, 429, 500, 507]) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      new Response("private input", { status, headers: { "Retry-After": "60" } }));
    await assert.rejects(createBot({ meetingUrl }), RecallHttpError);
    assert.equal(fetch.mock.callCount(), 1);
  }
});

// Two recording segments can expose different media. The CLI should report availability and timestamps while discarding signed links that would grant access to the media.
test("recordings expose availability for each segment without leaking private links", async t => {
  const log = t.mock.method(console, "log", () => {});
  const media = { data: { download_url: "https://example.test/private?signature=secret" } };
  const recordings = [
    { id, started_at: "2026-01-01T00:00:00Z", status: { code: "done" }, media_shortcuts: { video_mixed: media, transcript: null } },
    { id: id.replace(/1$/, "2"), status: { code: "processing" }, media_shortcuts: { transcript: media } },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...created, recordings }));
  const bot = await getBot(id);
  assert.deepEqual(bot.recordings, [
    { id, startedAtMs: Date.UTC(2026, 0, 1), status: "done", videoAvailable: true, transcriptAvailable: false },
    { id: recordings[1].id, status: "processing", videoAvailable: false, transcriptAvailable: true },
  ]);
  await runCommand(["recordings", id]);
  assert.doesNotMatch(JSON.stringify([bot, log.mock.calls]), /secret|private/);
});

// Treat provider JSON as untrusted input. Even a valid-looking response for the wrong UUID must be rejected before it can affect a customer's meeting.
test("invalid JSON, mismatched IDs and malformed histories fail explicitly", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("not JSON"));
  await assert.rejects(getBot(id), /JSON/);
  for (const value of [null, "text", [], {}, { ...created, recordings: [null] }, { ...created, recordings: {} }, { id, status_changes: [null] }, { ...created, id: id.replace(/1$/, "2") }, { id }, { id, status_changes: [{}] }]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(value));
    await assert.rejects(getBot(id), /Recall returned/);
  }
});

// Leave accepts an empty successful response. Verify the exact target because sending this request to the wrong bot would interrupt a different meeting.
test("leave targets the explicit bot, accepts an empty response and reports HTTP failures", async t => {
  t.mock.method(console, "log", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  const directory = await mkdtemp(join(tmpdir(), "recall-leave-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await runCommand(["leave", id], directory);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, `https://eu-central-1.recall.ai/api/v1/bot/${id}/leave_call/`);
  assert.equal(options?.method, "POST");
  assert.equal(new Headers(options?.headers).get("authorization"), "Token test-key");
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 400 }));
  await assert.rejects(leaveBot(id), /HTTP 400/);
});

// Simulate a CLI restart after a server error and then move the stored reservation outside the safety window. Replays must preserve their key and eventually stop without a fresh POST.
test("a restarted CLI keeps pending keys and refuses to replay stale operations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "recall-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  process.env.RECALL_TEST_MEETING_URL = meetingUrl;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
  await assert.rejects(runCommand(["create"], directory), /HTTP 500/);
  await assert.rejects(runCommand(["create"], directory), /HTTP 500/);
  const keys = fetch.mock.calls.map(call => new Headers(call.arguments[1]?.headers).get("idempotency-key"));
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  transaction(directory, db => {
    const raw = JSON.stringify(db.prepare("SELECT * FROM sessions").get());
    assert.doesNotMatch(raw, /private|test-key/);
    db.prepare("UPDATE sessions SET startedAt=?").run(Date.now() - 3600_000);
  });
  await assert.rejects(runCommand(["create"], directory), /safe retry window/);
  assert.equal(fetch.mock.callCount(), 2);
});

// Exercise the operator workflow from an empty state through create, lookup and leave. Verify the local selection survives command boundaries without disclosing the API key or invitation.
test("the CLI saves the ID and reopens the same bot without creating another", async t => {
  const directory = await mkdtemp(join(tmpdir(), "recall-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = t.mock.method(console, "log", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) =>
    options.method === "POST" ? Response.json(created, { status: 201 }) : Response.json({ id, status_changes: history }));
  await assert.rejects(runCommand(["get"], directory), /saved bot ID/);
  await assert.rejects(runCommand(["leave"], directory), /saved bot ID/);
  await assert.rejects(runCommand(["create"], directory), /RECALL_TEST_MEETING_URL/);
  process.env.RECALL_TEST_MEETING_URL = meetingUrl;
  await runCommand(["create"], directory);
  assert.equal(transaction(directory, selectedBot), id);
  // A legacy label must never override the selected bot or trigger another POST.
  await assert.rejects(runCommand(["create", "rehearsal-2"], directory), /without a call label/);
  await runCommand(["get"], directory);
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[1]?.method), ["POST", "GET"]);
  await runCommand(["leave"], directory);
  assert.equal(fetch.mock.calls[2].arguments[0], `https://eu-central-1.recall.ai/api/v1/bot/${id}/leave_call/`);
  assert.equal(transaction(directory, selectedBot), id);
  const output = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(output, /joining_call[\s\S]*fatal  meeting_not_found/);
  assert.doesNotMatch(output, /private|test-key/);
});