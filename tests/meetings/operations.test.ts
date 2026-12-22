import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, afterEach } from "node:test";
import { demoRequest, dispatchBot } from "../../src/meetings/dispatch.ts";
import { recordDelivery } from "../../src/meetings/events.ts";
import { localCapacity, operations } from "../../src/meetings/operations.ts";
import { requestLeave } from "../../src/meetings/recovery.ts";
import { runCommand } from "../../src/recall/cli.ts";
import type { CreateBotRequest } from "../../src/recall/types.ts";

const env = process.env;
const realFetch = globalThis.fetch;
let dir: string;
let active: boolean;
let posted: CreateBotRequest[];
const room = (name: string) => demoRequest("https://example.test/room/" + name);

beforeEach(async () => {
  // No inherited product settings or real API calls. Each test gets its own database.
  dir = await mkdtemp(join(tmpdir(), "bot-ops-"));
  process.env = { RECALL_REGION: "us-west-2", RECALL_API_KEY: "test-only" };
  active = true;
  posted = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") {
      if (String(url).endsWith("/leave_call/")) return new Response(null, { status: 200 });
      posted.push(JSON.parse(String(options.body)));
      return Response.json({ id: randomUUID(), status_changes: [] });
    }
    const code = active ? "in_call_recording" : "done";
    return Response.json({ id: String(url).split("/").at(-2),
      status_changes: [{ code, created_at: new Date().toISOString() }] });
  };
});
afterEach(async () => {
  process.env = env;
  globalThis.fetch = realFetch;
  await rm(dir, { recursive: true, force: true });
});

// Different rooms cannot rely on the same room lock. The transaction must prevent the second caller from claiming the first caller's final slot.
test("application capacity is atomic across rooms and customers", async () => {
  process.env.BOT_MAX_ACTIVE = "1";
  const results = await Promise.allSettled([
    dispatchBot(dir, room("a")), dispatchBot(dir, { ...room("b"), customerId: "another" }),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(posted.length, 1);
  assert.equal(localCapacity(dir).available, 0);
});

// A user cannot bypass a cap by changing rooms or assistants. A colleague can reuse the same bot for free. A different customer retains its own allowance.
test("user and customer limits share a bot but isolate different accounts", async () => {
  process.env.BOT_MAX_ACTIVE_PER_USER = "1";
  process.env.BOT_MAX_ACTIVE_PER_CUSTOMER = "2";
  const first = await dispatchBot(dir, room("a"));
  const reused = await dispatchBot(dir, { ...room("a"), actorId: "rep-two" });
  assert.equal(first.id, reused.id);
  await assert.rejects(dispatchBot(dir, { ...room("b"), assistantId: "another" }), /user concurrency/);
  await dispatchBot(dir, { ...room("b"), actorId: "rep-two" });
  await assert.rejects(dispatchBot(dir, { ...room("c"), actorId: "rep-three" }), /customer concurrency/);
  await dispatchBot(dir, { ...room("c"), customerId: "other" });
  assert.equal(posted.length, 3);
  const { held } = localCapacity(dir);
  assert.equal(held[0].customerRef, held[1].customerRef);
  assert.notEqual(held[0].actorRef, held[1].actorRef);
  assert.notEqual(held[0].customerRef, held[2].customerRef);
  assert.equal(held[0].customerSlots, 2);
  assert.doesNotMatch(JSON.stringify(held), /rep-two|demo-customer/);
});

// A leave acknowledgement only proves Recall accepted the command. A missing exit webhook should keep the slot occupied until a GET confirms departure.
test("unconfirmed leave warns and explicit retrieval repairs capacity", async t => {
  t.mock.method(console, "log", () => {});
  process.env.BOT_MAX_ACTIVE = "1";
  const { id } = await dispatchBot(dir, room("a"));
  await requestLeave(dir, id);
  await assert.rejects(dispatchBot(dir, room("b")), /application concurrency/);
  assert.match(localCapacity(dir, Date.now() + 61_000).held[0].alerts[0], /Leave unconfirmed/);
  active = false;
  await runCommand(["get", id], dir);
  assert.equal(localCapacity(dir).occupied, 0);
  await dispatchBot(dir, room("b"));
});

// Capacity returns after departure. The burst guard still counts the original join. Replaying its webhook must never release another session's slot.
test("departure releases concurrency while the rolling start limit remains", async () => {
  process.env.BOT_MAX_STARTS_PER_USER_PER_MINUTE = "1";
  const { id } = await dispatchBot(dir, room("a"));
  const event = { botId: id, event: "bot.call_ended", updatedAt: new Date().toISOString(),
    channel: "dashboard" as const, subCode: null };
  recordDelivery(dir, "joined", { ...event, event: "bot.in_call_recording", updatedAt: new Date(Date.now() - 5000).toISOString() });
  recordDelivery(dir, "late", { ...event, event: "bot.joining_call", updatedAt: new Date(Date.now() - 10000).toISOString() });
  assert.equal(localCapacity(dir).held[0].status, "in_call_recording");
  recordDelivery(dir, "one", event);
  assert.equal(localCapacity(dir).occupied, 0);
  await assert.rejects(dispatchBot(dir, room("b")), /user starts/);
  await dispatchBot(dir, { ...room("c"), actorId: "another" });
  assert.equal(recordDelivery(dir, "two", event), false);
  assert.equal(localCapacity(dir).occupied, 1);
  process.env.BOT_MAX_STARTS_PER_MINUTE = "2";
  await assert.rejects(dispatchBot(dir, { ...room("d"), customerId: "another" }), /starts per minute/);
});

// The provider might have created the bot before returning a 500. A fresh room cannot overbook the last slot. Retrying the original session is safe.
test("uncertain requests reserve capacity without double counting a replay", async () => {
  process.env.BOT_MAX_ACTIVE = "1";
  const working = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 500 });
  await assert.rejects(dispatchBot(dir, room("a")), /500/);
  assert.match(localCapacity(dir, Date.now()+61_000).held[0].alerts[0], /Unresolved/);
  globalThis.fetch = working;
  await assert.rejects(dispatchBot(dir, room("b")), /application concurrency/);
  await dispatchBot(dir, room("a"));
  assert.equal(localCapacity(dir).reservations, 1);
});

// Inspect the Create Bot request rather than sleeping through a timeout. Recall owns these departure timers after the request leaves our process.
test("native automatic_leave receives overrides and invalid limits fail before POST", async () => {
  process.env.BOT_MAX_ACTIVE = "-1";
  await assert.rejects(dispatchBot(dir, room("a")), /BOT_MAX_ACTIVE/);
  process.env.BOT_MAX_ACTIVE = "0";
  await assert.rejects(dispatchBot(dir, room("a")), /application concurrency/);
  process.env.BOT_MAX_ACTIVE = "1";
  process.env.BOT_RECORDING_SECONDS = "3.5";
  await assert.rejects(dispatchBot(dir, room("a")), /BOT_RECORDING_SECONDS/);
  process.env.BOT_RECORDING_SECONDS = "1800";
  await dispatchBot(dir, room("a"));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].automatic_leave, {
    waiting_room_timeout: 300, noone_joined_timeout: 300,
    in_call_not_recording_timeout: 300, in_call_recording_timeout: 1800,
  });
});

// Request a separate filtered inventory after reading the total. Only follow a next link on the regional List Bots endpoint.
test("workspace inventory uses reported usage, flags hangs and separates future and completed calls", async () => {
  const now = Date.now();
  const bot = (code: string, seconds: number) => ({ id: randomUUID(), metadata: { secret: "private" },
    join_at: new Date(now - seconds*1000).toISOString(),
    status_changes: [{ code, created_at: new Date(now - seconds*1000).toISOString() }] });
  const pages = [
    { count: 53, next: "https://example.test/private", results: [bot("done",1000)] },
    { count: 4, next: "https://us-west-2.recall.ai/api/v1/bot/?status=in_waiting_room&page=7", results: [bot("joining_call",190), bot("ready",-600)] },
    { count: 4, next: null, results: [bot("call_ended",350),bot("in_call_recording",30)] },
  ];
  const urls: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, "GET");
    urls.push(String(url));
    return Response.json(String(url).endsWith("billing/usage/") ? { bot_total: 315 } : pages.shift());
  };
  const report = await operations(dir, now);
  assert.equal(report.workspace.reportedMinutes, 5.25);
  assert.equal(report.workspace.totalBots, 53);
  assert.equal(report.workspace.active, 2);
  assert.equal(report.workspace.scheduled, 1);
  assert.equal(report.workspace.processing, 1);
  assert.equal(report.workspace.bots.filter(b => b.alerts.length).length, 2);
  assert.equal(report.needsAttention, true);
  assert.ok(urls.some(url => url.includes("status=in_waiting_room") && url.endsWith("page=7")));
  assert.ok(urls.every(u => u.startsWith("https://us-west-2.recall.ai/api/v1/")));
  assert.doesNotMatch(JSON.stringify(report), /private|test-only/);
});

// Never send the API key to a host supplied by a pagination URL. Preserve the safe rows and show that the inventory is incomplete.
test("unexpected pagination targets end the scan without forwarding credentials", async () => {
  const calls: string[] = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return Response.json(String(url).endsWith("usage/") ? { bot_total: 0 } : {
      count: 30, next: "https://outside.example/api/v1/bot/?page=2", results: [],
    });
  };
  const report = await operations(dir);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => url.startsWith("https://us-west-2.recall.ai/api/v1/")));
  assert.match(report.warnings.join(" "), /Incomplete inventory/);
});

// An outage must never display a reassuring zero or cancel a customer's session. Keep local visibility even with both provider endpoints unavailable.
test("a failed lookup reports missing values and keeps capacity occupied", async () => {
  await dispatchBot(dir, room("a"));
  globalThis.fetch = async url => String(url).endsWith("usage/")
    ? new Response("private", { status: 429 }) : Response.json({ results: [{}], count: 1, next: null });
  const report = await operations(dir);
  assert.equal(report.workspace.active, null);
  assert.equal(report.workspace.reportedSeconds, null);
  assert.equal(report.local.occupied, 1);
  assert.equal(report.warnings.length, 2);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});