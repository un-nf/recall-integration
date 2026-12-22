import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, afterEach } from "node:test";
import { promisify } from "node:util";
import { demoRequest, dispatchBot, roomScope, reconcileBot } from "../../src/meetings/dispatch.ts";
import { parseEvent, recordDelivery, type StatusEvent } from "../../src/meetings/events.ts";
import { meetingStatus } from "../../src/meetings/report.ts";
import { recentFailures, requestLeave } from "../../src/meetings/recovery.ts";
import { transaction } from "../../src/meetings/store.ts";
import { runCommand } from "../../src/recall/cli.ts";

const original = process.env;
const fetchBefore = globalThis.fetch;
const request = demoRequest("https://meet.google.com/abc-defg-hij?authuser=private");
let directory: string;
let active: boolean;
let creates: RequestInit[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "recall-state-"));
  process.env = { ...original, RECALL_REGION: "us-west-2", RECALL_API_KEY: "synthetic",
    RECALL_TEST_MEETING_URL: request.meetingUrl };
  delete process.env.RECALL_AUTO_RECOVERY;
  // Ignore local operator limits so these fixtures are deterministic on a configured workstation.
  for (const name of Object.keys(process.env)) if (name.startsWith("BOT_")) delete process.env[name];
  delete process.env.RECALL_LIVE_TRANSCRIPTION;
  active = true;
  creates = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") {
      creates.push(init);
      return Response.json({ id: randomUUID(), status_changes: [] }, { status: 201 });
    }
    return Response.json({ id: String(url).split("/").at(-2), status_changes: [
      { code: active ? "in_call_recording" : "done", created_at: new Date().toISOString() },
    ] });
  };
});
afterEach(async () => {
  process.env = original;
  globalThis.fetch = fetchBefore;
  await rm(directory, { recursive: true, force: true });
});

// Exercise the same commands a developer runs when a bot drops midway through a recurring call. Verify both IDs in outbound metadata, then start next week and reject a late or cross-customer continuation.
test("manual rejoin keeps the occurrence, next week starts another, older or foreign requests cannot reopen it", async t => {
  t.mock.method(console, "log", () => {});
  await runCommand(["create"], directory);
  const first = meetingStatus(directory);
  await runCommand(["rejoin", first.meetingId], directory);
  await assert.rejects(runCommand(["rejoin", randomUUID()], directory), /Unknown meeting/);
  assert.equal(creates.length, 1);
  active = false;
  await runCommand(["rejoin", first.meetingId], directory);
  const again = meetingStatus(directory);
  assert.equal(again.meetingId, first.meetingId);
  assert.equal(again.sessions.length, 2);
  for (const field of ["botId","sessionId"] as const) {
    assert.notEqual(again.sessions[0][field], again.sessions[1][field]);
  }
  for (const [i, init] of creates.entries()) {
    assert.deepEqual(JSON.parse(String(init.body)).metadata, {
      meeting_id: first.meetingId, session_id: again.sessions[i].sessionId,
    });
  }
  await runCommand(["create"], directory);
  assert.notEqual(meetingStatus(directory).meetingId, first.meetingId);
  await assert.rejects(runCommand(["rejoin", first.meetingId], directory), /older meeting/);
  await assert.rejects(dispatchBot(directory, { ...request, customerId: "other", meetingId: first.meetingId }), /customer/);
  assert.equal(creates.length, 3);
});

// Supply IDs from a simulated CRM. The same join request must remain idempotent after departure. Another customer cannot claim that history, even if it knows the session UUID.
test("host session replay is stable after shutdown, conflicting joins cannot steal an active room", async () => {
  const join = { ...request, meetingId: randomUUID(), sessionId: randomUUID() };
  const first = await dispatchBot(directory, join);
  await assert.rejects(dispatchBot(directory, { ...request, meetingId: randomUUID() }), /active/);
  await assert.rejects(dispatchBot(directory, { ...join, customerId: "other" }), /another request/);
  active = false;
  assert.deepEqual(await dispatchBot(directory, join), { ...first, reused: true });
  assert.equal(creates.length, 1);
});

// Spawn actual Node processes with a shared temporary SQLite directory. Each child has a mock fetch that records its POST and waits. This catches races that an in-process Promise cache could hide.
test("independent processes share one reservation across a slow POST", async () => {
  const child = `
    import { appendFileSync } from "node:fs";
    import { dispatchBot, demoRequest } from "./src/meetings/dispatch.ts";
    const directory = process.argv[1];
    globalThis.fetch = async (url, init) => {
      if (init.method === "POST") {
        appendFileSync(directory + "/posts", "x");
        await new Promise(resolve => setTimeout(resolve, 300));
        return Response.json({ id: crypto.randomUUID(), status_changes: [] });
      }
      return Response.json({ id: url.split("/").at(-2), status_changes: [] });
    };
    console.log(JSON.stringify(await dispatchBot(directory, demoRequest(process.env.RECALL_TEST_MEETING_URL))));
  `;
  const processes = await Promise.all(Array.from({ length: 4 }, () =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", child, directory])));
  assert.equal(await readFile(join(directory, "posts"), "utf8"), "x");
  assert.equal(new Set(processes.map(p => JSON.parse(p.stdout).id)).size, 1);
});

// Compare a definite first-request rejection with a server failure whose outcome is unknown. Only the rejected request permits a fresh key. Changed admission parameters cannot be replayed under the old key.
test("cached rejection allows a corrected request, unknown outcome blocks payload changes", async () => {
  globalThis.fetch = async (_url, init) => {
    creates.push(init!);
    return new Response(null, { status: creates.length === 1 ? 400 : 500 });
  };
  await assert.rejects(dispatchBot(directory, request), /400/);
  assert.equal(meetingStatus(directory).sessions[0].outcome, "rejected");
  await assert.rejects(dispatchBot(directory, request), /500/);
  const keys = creates.map(req => new Headers(req.headers).get("idempotency-key"));
  assert.notEqual(keys[0], keys[1]);
  assert.equal(meetingStatus(directory).sessions[0].outcome, "uncertain");
  await assert.rejects(dispatchBot(directory, { ...request, meetingUrl: request.meetingUrl + "2" }), /settings changed/);
  await assert.rejects(dispatchBot(directory, { ...request, meetingId: randomUUID() }), /unresolved/);
  assert.equal(creates.length, 2);
});

// Use the HTTP-date variant of Retry-After and dispatch again immediately. The second call must consult the stored deadline before connecting, even across separate CLI invocations.
test("long Retry-After applies to the next CLI invocation too", async () => {
  globalThis.fetch = async (_url, init) => {
    creates.push(init!);
    return new Response(null, { status: 429, headers: { "Retry-After": new Date(Date.now()+60_000).toUTCString() } });
  };
  await assert.rejects(dispatchBot(directory, request), /429/);
  assert.ok(meetingStatus(directory).sessions[0].retryAt);
  await assert.rejects(dispatchBot(directory, request), /Retry-After/);
  assert.equal(creates.length, 1);
});

// An exhausted ad hoc bot pool can return 507 without a Retry-After header. Keep the same key and prevent a second command from skipping the 30-second wait.
test("ad hoc capacity errors save the retry deadline across invocations", async () => {
  globalThis.fetch = async (_url, init) => {
    creates.push(init!);
    return new Response(null, { status: 507 });
  };
  const now = Date.now();
  await assert.rejects(dispatchBot(directory, request), /507/);
  const session = meetingStatus(directory).sessions[0];
  assert.ok(session.retryAt && Date.parse(session.retryAt) >= now + 30_000);
  await assert.rejects(dispatchBot(directory, request), /Retry-After/);
  assert.equal(creates.length, 1);
});

// Two operators press leave at once. Both calls should finish but the mock must see one leave request with a distinct idempotency key. The CLI also needs a durable acknowledgement.
test("a leave is serialized, durable and idempotent across callers", async () => {
  const { id } = await dispatchBot(directory, request);
  globalThis.fetch = async (_url, init) => {
    creates.push(init!);
    return new Response(null, { status: 200 });
  };
  await Promise.all([requestLeave(directory, id), requestLeave(directory, id)]);
  assert.equal(creates.length, 2);
  assert.ok(new Headers(creates[1].headers).get("idempotency-key"));
  assert.equal(meetingStatus(directory).sessions[0].leave, "accepted");
});

// Reproduce out-of-order webhook delivery down to microseconds. Late updates cannot rewind final state, cross-link another bot's recording or turn a failed transcript into a complete report.
test("late events cannot rewind lifecycle or cross resource boundaries, and partial artifacts remain visible", async () => {
  const { id: botId } = await dispatchBot(directory, request, true);
  const recordingId = randomUUID(), transcriptId = randomUUID();
  const send = (event: string, micro: number, extra: Partial<StatusEvent> = {}) =>
    recordDelivery(directory, randomUUID(), {
      botId, channel: "dashboard", event, updatedAt: "2026-12-21T21:10:41.54639" + micro + "Z", subCode: null,
      ...extra,
    });
  const state = () => meetingStatus(directory).sessions[0];
  send("bot.in_call_recording", 2);
  send("bot.in_waiting_room", 0);
  send("bot.in_call_not_recording", 1);
  assert.equal(state().botStatus, "bot.in_call_recording");
  assert.equal(send("bot.in_call_recording", 2), false);
  send("bot.done", 5);
  send("bot.call_ended", 4);
  send("bot.joining_call", 8);
  assert.equal(state().botStatus, "bot.done");
  assert.equal(state().outcome, "awaiting_artifacts");
  send("recording.done", 5, { recordingId });
  send("recording.processing", 3, { recordingId });
  send("transcript.failed", 6, { recordingId, transcriptId });
  assert.equal(state().outcome, "partial");
  assert.equal(state().recordings[0].status, "recording.done");
  assert.throws(() => send("recording.done", 5, { recordingId, botId: randomUUID() }), /422/);
  assert.throws(() => send("transcript.done", 6, { recordingId: randomUUID(), transcriptId }), /422/);
  assert.equal(state().recordings.length, 1);
  assert.doesNotMatch(JSON.stringify(state()), /operationKey|fingerprint|private|synthetic/);
});

// Simulate a fast webhook arriving while Create Bot is still in flight. Give its retry a different delivery ID. Once the bot is linked, exactly one word should be counted and no raw speech stored.
test("timed speech deduplicates across IDs and late linkage preserves pre-confirmation events", async () => {
  const botId = randomUUID(), recording = { id: randomUUID() }, transcript = { id: randomUUID() };
  const words = [{ text: "secret-speech", start_timestamp: { relative: 2 }, end_timestamp: { relative: 3 } }];
  const live = parseEvent("live", { event: "transcript.data",
    data: { bot: { id: botId }, recording, transcript, data: { words, participant: { id: 2, name: "secret-name" } } },
  })!;
  assert.ok(recordDelivery(directory, randomUUID(), live));
  assert.equal(recordDelivery(directory, randomUUID(), live), false);
  globalThis.fetch = async () => Response.json({ id: botId, status_changes: [] });
  await dispatchBot(directory, request, true);
  assert.equal(meetingStatus(directory).sessions[0].recordings[0].transcripts[0].words, 1);
  assert.doesNotMatch(await readFile(join(directory, "meetings.sqlite"), "utf8"), /secret-speech|secret-name/);
  recordDelivery(directory, randomUUID(), { event: "bot.fatal", botId, channel: "dashboard",
    updatedAt: new Date().toISOString(), subCode: "google_meet_internal_error" });
  assert.equal(recentFailures(directory).length, 1);
});

// Build the old file layout, interrupt the import and then try again. Verify that the original bot remains findable without a fresh POST and that rollback left the previous files intact.
test("legacy migration is atomic, respects earlier IDs and leaves the old files untouched", async () => {
  const folder = join(directory, "calls", roomScope(request));
  await mkdir(folder, { recursive: true });
  const meetingId = randomUUID(), botId = randomUUID();
  const file = join(folder, "1.json");
  await writeFile(file, JSON.stringify({ meetingId, startedAt: Date.now(), key: randomUUID() }));
  await writeFile(join(folder, "1.id"), botId);
  assert.throws(() => transaction(directory, db => {
    db.exec("DELETE FROM sessions");
    throw new Error("injected failure");
  }), /injected/);
  assert.equal(meetingStatus(directory).meetingId, meetingId);
  assert.equal((await dispatchBot(directory, request)).id, botId);
  assert.equal(await readFile(join(folder, "1.id"), "utf8"), botId);
  assert.equal(creates.length, 0);
});

// An auth failure on a later attempt says nothing about an earlier lost response. Only matching metadata from Retrieve Bot may attach that remote ID to the unresolved local session.
test("a lost response followed by an auth error requires matching metadata for reconciliation", async () => {
  const id = randomUUID();
  const methods: string[] = [];
  let metadata: Record<string,string> = {};
  globalThis.fetch = async (_url, init) => {
    methods.push(init!.method!);
    if (init!.method === "GET") return Response.json({ id, status_changes: [], metadata });
    return new Response(null, { status: methods.length === 1 ? 500 : 401 });
  };
  await assert.rejects(dispatchBot(directory, request), /500/);
  await assert.rejects(dispatchBot(directory, request), /401/);
  const { meetingId, sessions: [session] } = meetingStatus(directory);
  assert.equal(session.phase, "uncertain");
  await assert.rejects(reconcileBot(directory, session.sessionId, id), /metadata/);
  metadata = { meeting_id: meetingId, session_id: session.sessionId };
  assert.equal((await reconcileBot(directory, session.sessionId, id)).id, id);
  assert.equal(meetingStatus(directory).sessions[0].phase, "confirmed");
  assert.deepEqual(methods, ["POST","POST","GET","GET"]);
});

// Reject dates that permissive Date.parse would reinterpret or roll forward. Incorrect timestamps could make a stale lifecycle change appear newer than a real departure.
test("malformed timestamps and impossible dates do not become lifecycle facts", () => {
  for (const updated_at of ["1", "2026-02-30T12:00:00Z", "2026-01-01T12:00:00"]) {
    assert.throws(() => parseEvent("dashboard", {
      event: "bot.done", data: { bot: { id: randomUUID() }, data: { code: "done", updated_at } },
    }), /400/);
  }
});

// Exit the child process inside its mock POST, leaving an unresolved reservation. The next process must acquire the released OS lock and replay the exact original request bytes and key.
test("process exit after POST releases ownership and replays the original key and payload", async () => {
  const child = `
    import { writeFileSync } from "node:fs";
    import { dispatchBot, demoRequest } from "./src/meetings/dispatch.ts";
    const directory = process.argv[1];
    globalThis.fetch = async (url, init) => {
      writeFileSync(directory + "/wire", JSON.stringify([init.headers["Idempotency-Key"], init.body]));
      process.exit(23);
    };
    await dispatchBot(directory, demoRequest(process.env.RECALL_TEST_MEETING_URL));
  `;
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", child, directory]), { code: 23 });
  const [key, body] = JSON.parse(await readFile(join(directory, "wire"), "utf8"));
  assert.equal(meetingStatus(directory).sessions[0].phase, "pending");
  await dispatchBot(directory, request);
  assert.equal(creates.length, 1);
  assert.equal(new Headers(creates[0].headers).get("idempotency-key"), key);
  assert.equal(creates[0].body, body);
  assert.equal(meetingStatus(directory).sessions.length, 1);
});

// Request live transcription and finish the video first. The local report must still wait until a separate transcript.done arrives for the same recording.
test("a completed video cannot stand in for an expected transcript", async () => {
  process.env.RECALL_LIVE_TRANSCRIPTION = "true";
  process.env.PUBLIC_API_BASE_URL = "https://example.test";
  process.env.RECALL_WORKSPACE_VERIFICATION_SECRET = "whsec_" + Buffer.from("synthetic").toString("base64");
  const { id: botId } = await dispatchBot(directory, request);
  const recordingId = randomUUID();
  const status: StatusEvent = {
    botId, event: "bot.done", updatedAt: new Date().toISOString(), channel: "dashboard", subCode: null,
  };
  recordDelivery(directory, randomUUID(), status);
  recordDelivery(directory, randomUUID(), { ...status, event: "recording.done", recordingId });
  assert.equal(meetingStatus(directory).sessions[0].outcome, "awaiting_artifacts");
  recordDelivery(directory, randomUUID(), { ...status, event: "transcript.done", recordingId, transcriptId: randomUUID() });
  assert.equal(meetingStatus(directory).sessions[0].outcome, "complete");
});

// Even a successful HTTP response is unsafe if Recall returns mismatched metadata. Preserve the reservation as uncertain so it can be reconciled without creating another bot.
test("unexpected create metadata never binds the wrong session", async () => {
  globalThis.fetch = async () => Response.json({
    id: randomUUID(), metadata: { meeting_id: randomUUID(), session_id: randomUUID() }, status_changes: [],
  });
  await assert.rejects(dispatchBot(directory, request), /different meeting/);
  const session = meetingStatus(directory).sessions[0];
  assert.equal(session.botId, null);
  assert.equal(session.phase, "uncertain");
});

// Use contradictory statuses separated by only a few microseconds. A later active observation prevents a new dispatch even if the terminal entry was last in the received array.
test("a later active status in the same millisecond prevents dispatch despite an older terminal observation", async () => {
  const first = await dispatchBot(directory, request);
  globalThis.fetch = async (_url, init) => {
    assert.equal(init?.method, "GET");
    return Response.json({ id: first.id, status_changes: [
      { code: "in_call_recording", created_at: "2026-12-21T21:10:41.546398Z" },
      { code: "call_ended", created_at: "2026-12-21T21:10:41.546390Z" },
    ] });
  };
  assert.equal((await dispatchBot(directory, request)).id, first.id);
});