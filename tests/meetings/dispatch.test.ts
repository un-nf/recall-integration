import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { dispatchBot } from "../../src/meetings/dispatch.ts";
import { runCommand } from "../../src/recall/cli.ts";

const room = "https://meet.google.com/abc-defg-hij";
const request = { customerId: "customer-a", assistantId: "coach", meetingUrl: room };
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
let directory: string;
let statuses: string[];
let keys: string[];
let lookupFailure: boolean;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "meeting-dispatch-"));
  process.env = { ...originalEnv, RECALL_REGION: "us-west-2", RECALL_API_KEY: "test-key", RECALL_TEST_MEETING_URL: room };
  delete process.env.RECALL_LIVE_TRANSCRIPTION;
  statuses = ["in_call_recording"];
  keys = [];
  lookupFailure = false;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key");
      assert.ok(key);
      keys.push(key);
      return Response.json({ id: key, status_changes: [] }, { status: 201 });
    }
    if (lookupFailure) return new Response(null, { status: 503 });
    const id = String(url).split("/").at(-2);
    const status_changes = statuses.map(code => ({ code, created_at: "2026-12-21T12:00:00Z" }));
    return Response.json({ id, status_changes });
  };
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
  await rm(directory, { recursive: true, force: true });
});

test("joining, active, unknown and empty histories all keep the original bot", async () => {
  const first = await dispatchBot(directory, request);
  for (const state of [[], ["joining_call"], ["in_waiting_room"], ["in_call_not_recording"],
    ["in_call_recording"], ["novel_status"]]) {
    statuses = state;
    assert.deepEqual(await dispatchBot(directory, request), { id: first.id, reused: true });
  }
  lookupFailure = true;
  await assert.rejects(dispatchBot(directory, request), /HTTP 503/);
  assert.equal(keys.length, 1);
});

test("concurrent requests share one creation, including after the previous bot left", async () => {
  const start = () => Promise.all(Array.from({ length: 8 }, () => dispatchBot(directory, request)));
  const first = await start();
  assert.equal(keys.length, 1);
  assert.ok(first.every(bot => bot.id === first[0].id));
  statuses = ["in_call_recording", "call_ended", "recording_done"];
  const second = await start();
  assert.equal(keys.length, 2);
  assert.notEqual(first[0].id, second[0].id);
  assert.ok(second.every(bot => bot.id === second[0].id));
});

test("confirmed shutdown or fatal failure permits another call on the same link", async () => {
  const first = await dispatchBot(directory, request);
  statuses = ["done"];
  const second = await dispatchBot(directory, request);
  statuses = ["fatal"];
  const third = await dispatchBot(directory, request);
  assert.equal(new Set([first.id, second.id, third.id]).size, 3);
});

test("separate customers, assistant identities and rooms can each have a bot", async () => {
  await dispatchBot(directory, request);
  await dispatchBot(directory, { ...request, customerId: "customer-b" });
  await dispatchBot(directory, { ...request, assistantId: "interpreter" });
  await dispatchBot(directory, { ...request, meetingUrl: "https://meet.google.com/zzz-yyyy-xxx" });
  await assert.rejects(dispatchBot(directory, { ...request, customerId: " " }), /required/);
  assert.equal(new Set(keys).size, 4);
});

test("common variants of a meeting invitation resolve to the same room", async () => {
  for (const [a, b] of [
    [room, room + "/?authuser=1#join"],
    ["https://us02web.zoom.us/j/123456789?pwd=one", "https://zoom.us/wc/123456789/join?pwd=two"],
    ["https://teams.microsoft.com/meet/456?p=a", "https://teams.microsoft.com/meet/456?p=b"],
  ]) {
    const first = await dispatchBot(directory, { ...request, meetingUrl: a });
    const second = await dispatchBot(directory, { ...request, meetingUrl: b });
    assert.equal(first.id, second.id);
  }
  assert.equal(keys.length, 3);
});

test("old CLI labels cannot bypass the active bot check", async t => {
  t.mock.method(console, "log", () => {});
  await runCommand(["create"], directory);
  await assert.rejects(runCommand(["create", "rehearsal-2"], directory), /without a call label/);
  await runCommand(["create"], directory);
  assert.equal(keys.length, 1);
});