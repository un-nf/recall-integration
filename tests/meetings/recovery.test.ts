import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, afterEach } from "node:test";
import { transaction, selectedBot } from "../../src/meetings/store.ts";
import { runCommand } from "../../src/recall/cli.ts";
import { recoverBot, stopRecovery, requestLeave } from "../../src/meetings/recovery.ts";
import type { StatusEvent } from "../../src/meetings/events.ts";
import type { CreateBotRequest } from "../../src/recall/types.ts";

const env = process.env;
const originalFetch = globalThis.fetch;
const reason = "google_meet_internal_error";
let directory: string;
let creates: { key: string; body: CreateBotRequest }[];
let status: string;
let waits: number[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "recall-recovery-"));
  process.env = {
    RECALL_AUTO_RECOVERY: "true", RECALL_API_KEY: "test-key", RECALL_REGION: "us-west-2",
    RECALL_TEST_MEETING_URL: "https://meet.google.com/abc-defg-hij",
  };
  creates = [];
  waits = [];
  status = "fatal";
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") {
      const key = new Headers(options.headers).get("Idempotency-Key")!;
      creates.push({ key, body: JSON.parse(String(options.body)) });
      return Response.json({ id: randomUUID(), status_changes: [] }, { status: 201 });
    }
    const id = String(url).split("/").at(-2);
    return Response.json({ id, status_changes: [
      { code: status, created_at: new Date().toISOString(), sub_code: reason },
    ] });
  };
});

afterEach(async () => {
  process.env = env;
  globalThis.fetch = originalFetch;
  await rm(directory, { recursive: true, force: true });
});

async function failure(): Promise<StatusEvent> {
  return {
    botId: transaction(directory, selectedBot),
    event: "bot.fatal", channel: "dashboard", subCode: reason, updatedAt: new Date().toISOString(),
  };
}

async function pause(ms: number) { waits.push(ms); }

// Replace the timer with a spy so the test can simulate both backoffs immediately. Duplicate failures and the third replacement attempt must not spend more credits or split the appointment.
test("two replacements keep one meeting ID and use separate request keys", async () => {
  await runCommand(["create"], directory);
  const first = await failure();
  await Promise.all([recoverBot(directory, first, pause), recoverBot(directory, first, pause)]);
  const second = await failure();
  assert.notEqual(first.botId, second.botId);
  await recoverBot(directory, first, pause);
  await recoverBot(directory, second, pause);
  const third = await failure();
  assert.notEqual(second.botId, third.botId);
  assert.equal(await recoverBot(directory, third, pause), undefined);
  assert.equal(creates.length, 3);
  assert.deepEqual(waits, [5000, 15000]);
  assert.equal(new Set(creates.map(c => c.key)).size, 3);
  assert.ok(creates[0].body.metadata?.meeting_id);
  assert.equal(new Set(creates.map(c => c.body.metadata?.meeting_id)).size, 1);
  assert.ok(creates.every(c => !c.body.recording_config));
});

// The webhook is a hint. Try stale and unsupported reasons, mismatch the provider lookup and during the delay. Each path must stop before POST, even if a valid failure arrived first.
test("blocked, stale, unrelated, nonfatal and unconfirmed events never create a replacement", async () => {
  await runCommand(["create"], directory);
  const original = await failure();
  for (const change of [
    { botId: randomUUID() }, { event: "bot.call_ended" }, { event: "transcript.failed" },
    { updatedAt: new Date(0).toISOString() }, { subCode: "google_meet_bot_blocked" },
    { subCode: "bot_kicked_from_call" }, { subCode: "unrecognized" }, { subCode: null },
  ]) {
    await recoverBot(directory, { ...original, ...change }, pause);
  }
  assert.deepEqual(waits, []);
  status = "joining_call";
  await recoverBot(directory, original, pause);
  status = "fatal";
  await recoverBot(directory, original, async () => stopRecovery(directory, original.botId));
  assert.equal(creates.length, 1);
});

// A server configuration change alone must never opt an old call into automatic replacement. Both the initial request and the running worker must consent to this policy.
test("recovery must be enabled at creation and at delivery", async () => {
  delete process.env.RECALL_AUTO_RECOVERY;
  await runCommand(["create"], directory);
  await recoverBot(directory, await failure(), pause);
  process.env.RECALL_AUTO_RECOVERY = "true";
  await recoverBot(directory, await failure(), pause);
  assert.equal(creates.length, 1);
  assert.deepEqual(waits, []);
});

// Exercise deployment mistakes before sending a bot. Once configured, inspect the outbound body for the separate live URL and ensure it contains neither signing secrets nor post-call event names.
test("the live option requires a secure origin and subscribes only to final speech", async () => {
  process.env.RECALL_LIVE_TRANSCRIPTION = "true";
  for (const origin of ["http://example.test", "https://localhost:3000", "https://127.0.0.1", "https://[::1]", "https://example.test/webhooks/recall"]) {
    process.env.PUBLIC_API_BASE_URL = origin;
    await assert.rejects(runCommand(["create"], directory), /HTTPS origin/);
  }
  process.env.PUBLIC_API_BASE_URL = "https://example.test";
  await assert.rejects(runCommand(["create"], directory), /VERIFICATION_SECRET/);
  assert.equal(creates.length, 0);
  process.env.RECALL_WORKSPACE_VERIFICATION_SECRET = "whsec_" + Buffer.from("test-key").toString("base64");
  await runCommand(["create"], directory);
  const config = creates[0].body.recording_config!;
  assert.deepEqual(config.realtime_endpoints, [{
    type: "webhook", url: "https://example.test/webhooks/transcript", events: ["transcript.data"],
  }]);
  assert.equal(config.transcript.provider.recallai_streaming.mode, "prioritize_low_latency");
  assert.doesNotMatch(JSON.stringify(config), /test-key|whsec_|transcript.done|bot.done/);
});

// Pause the replacement POST in flight while the operator requests leave. After confirmation, the implicit CLI target should follow only this automatic successor. An unrelated appointment must remain untouched.
test("a default leave follows a replacement already in flight without targeting another call", async () => {
  await runCommand(["create"], directory);
  const original = await failure();
  const replacement = randomUUID();
  const mock = globalThis.fetch;
  const posted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const left: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/leave_call/")) {
      left.push(String(url).split("/").at(-3)!);
      return new Response(null, { status: 200 });
    }
    if (init?.method === "POST") {
      posted.resolve();
      await finish.promise;
      return Response.json({ id: replacement, status_changes: [] });
    }
    return mock(url, init);
  };
  const recovery = recoverBot(directory, original, pause);
  await posted.promise;
  const leave = requestLeave(directory, original.botId, true);
  finish.resolve();
  assert.equal(await recovery, replacement);
  assert.equal(await leave, replacement);
  assert.deepEqual(left, [replacement]);
});