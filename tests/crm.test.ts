import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { CrmHost } from "../examples/crm/host.ts";
import { createCrm } from "../examples/crm/server.ts";
import { transaction } from "../src/meetings/store.ts";
import { createApp } from "../src/server.ts";

const env = process.env;
const localRequest = globalThis.fetch;
const secret = Buffer.from("fixture-key");
const deal = "deal_1042", other = "deal_1043";
let dir: string;
let servers: Server[];
let posts: string[];
let bot: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "relay-"));
  servers = [];
  posts = [];
  bot = randomUUID();
  process.env = {
    RECALL_REGION: "us-west-2", RECALL_API_KEY: "fixture-only",
    RECALL_WORKSPACE_VERIFICATION_SECRET: "whsec_" + secret.toString("base64"),
    RECALL_LIVE_TRANSCRIPTION: "true", PUBLIC_API_BASE_URL: "https://public.example.test",
  };
  // Capture all outbound Recall traffic. Only the test harness uses the real fetch function and only for these temporary loopback listeners.
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") posts.push(String(url));
    if (String(url).endsWith("leave_call/")) return new Response(null, { status: 200 });
    if (init?.method === "GET") return Response.json({
      id: String(url).split("/").at(-2), status_changes: [{ code: "done", created_at: new Date().toISOString() }],
    });
    return Response.json({ id: bot, status_changes: [] });
  };
});

afterEach(async () => {
  process.env = env;
  globalThis.fetch = localRequest;
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await rm(dir, { recursive: true, force: true });
});

async function listen(server: Server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

function post(origin: string, action: string, input: object, from = origin) {
  return localRequest(origin + "/api/" + action, {
    method: "POST", headers: { origin: from, "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
}

// Use the same response shape as the host while exercising its HTTP boundary.
type View = Extract<Awaited<ReturnType<CrmHost["handle"]>>, { turns: unknown }>;
async function fetchView(origin: string, input: object) {
  const response = await post(origin, "view", input);
  assert.equal(response.status, 200);
  return await response.json() as View;
}

function joinInput() {
  return { deal, url: "https://meet.google.com/abc-defg-hij", sessionId: randomUUID(), consent: true };
}

function signed(body: string) {
  const id = randomUUID();
  const time = String(Math.floor(Date.now()/1000));
  const mac = createHmac("sha256", secret).update([id,time,body].join(".")).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": time, "webhook-signature": "v1," + mac };
}

// A visitor reaching the tunnel must never see the CRM. Offline mode must remain unable to spend credits even if the machine already has a valid key.
test("private host, origin checks and offline dispatch gate are independent", async () => {
  const crm = await listen(createCrm(new CrmHost(dir, false)));
  const webhook = await listen(createApp(dir));
  assert.equal((await localRequest(crm)).status, 200);
  assert.equal((await localRequest(crm + "/.env")).status, 404);
  assert.equal((await localRequest(webhook)).status, 404);
  assert.equal((await post(webhook, "view", { deal })).status, 404);
  assert.equal((await post(crm, "join", joinInput(), "https://outside.test")).status, 403);
  assert.equal((await post(crm, "join", joinInput())).status, 400);
  assert.equal((await post(crm, "view", { deal: "unknown" })).status, 400);
  assert.equal(posts.length, 0);
});

// The paused sample is the README pricing example. Swap playbooks without a second bot and verify that only the intentionally saved note survives restart.
test("replay matches a split objection and saves notes only to the selected deal", async () => {
  const crm = await listen(createCrm(new CrmHost(dir, false)));
  const view = (input: object) => fetchView(crm, { deal, mode: "demo", ...input });
  assert.deepEqual((await view({ count: 6 })).moments, []);
  const data = await view({});
  assert.equal(data.moments.length, 1);
  assert.equal(data.turns[data.moments[0].turn].startSeconds, 258);
  assert.equal(data.moments[0].topic, "Pricing");
  assert.equal((await view({ book: "rollout" })).moments.at(-1)?.topic, "Resources");
  await post(crm, "note", { deal, note: "Confirm pilot team." });
  assert.equal((await view({ deal: other })).note, "");
  const reopened = await listen(createCrm(new CrmHost(dir, false)));
  assert.equal((await fetchView(reopened, { deal })).note, "Confirm pilot team.");
  assert.equal(posts.length, 0);
});

// Simulate the database layout used before the shared API. Reopening the CRM twice must restore only the original deal's history without dispatching again.
test("previous CRM join records remain readable through the shared integration", async () => {
  const host = new CrmHost(dir, true);
  const request = joinInput();
  await host.handle("join", request);
  const reference = { customerId: "demo-customer", type: "deal", id: deal };
  const [call] = host.meetings.listSessions(reference);
  transaction(dir, db => {
    db.exec("CREATE TABLE crm_joins (sessionId TEXT PRIMARY KEY, meetingId TEXT NOT NULL, dealId TEXT NOT NULL) STRICT");
    db.prepare("INSERT INTO crm_joins VALUES(?,?,?)").run(call.sessionId, call.meetingId, deal);
    db.exec("DROP TABLE meeting_links");
  });
  for (let i = 0; i < 2; i++) {
    const reopened = new CrmHost(dir, true);
    assert.deepEqual(reopened.meetings.listSessions(reference), [call]);
    assert.deepEqual(reopened.meetings.listSessions({ ...reference, id: other }), []);
  }
  assert.equal(posts.length, 1);
});

// A rep can inspect the current playbook and practice arbitrary lines without a real meeting. Even a live-enabled host must leave deal and call state alone.
test("phrase practice uses the selected playbook without dispatch or persistence", async () => {
  const crm = await listen(createCrm(new CrmHost(dir, true)));
  const catalog = await (await post(crm, "catalog", {})).json() as {
    books: { id: string; cooldownSeconds: number; rules: { topic: string; phrases: string[] }[] }[];
  };
  async function practice(text: string, book = "discovery") {
    const response = await post(crm, "practice", { deal, text, book });
    assert.equal(response.status, 200);
    const { preview } = await response.json() as { preview: { topic: string }[] };
    return preview.map(m => m.topic);
  }
  const before = await fetchView(crm, { deal });
  for (const book of catalog.books) {
    for (const rule of book.rules) {
      for (const phrase of rule.phrases) {
        assert.ok((await practice(phrase, book.id)).includes(rule.topic), phrase);
      }
    }
  }
  assert.deepEqual(await practice("That sounds expensive. I need to talk to finance."), ["Pricing", "Approval"]);
  assert.deepEqual(await practice("We already use another vendor."), ["Competition"]);
  assert.deepEqual(await practice("We need training.", "rollout"), ["Onboarding"]);
  assert.deepEqual(await practice("We need training."), []);
  assert.equal((await post(crm, "practice", { deal, book: "discovery", text: " " })).status, 400);
  assert.deepEqual(await fetchView(crm, { deal }), before);
  assert.equal(posts.length, 0);
});

// Test the entire live path without a meeting. Signed HTTP -> deduplication -> bot/session ownership -> explicit prospect -> private coaching -> leave.
test("verified words and bot controls stay with the authorized deal and session", async () => {
  const host = new CrmHost(dir, true);
  const crm = await listen(createCrm(host));
  const webhook = await listen(host.meetings.webhookServer());
  const request = joinInput();
  assert.equal((await post(crm, "join", { ...request, consent: false })).status, 400);
  const association = await (await post(crm, "join", request)).json() as { id: string; sessionId: string };
  assert.equal(association.id, bot);
  assert.equal((await post(crm, "join", request)).status, 200);
  assert.equal(posts.length, 1);
  const recording = { id: randomUUID() }, transcript = { id: randomUUID() };
  const input = { deal, session: association.sessionId, mode: "live", prospect: recording.id + ":0" };
  const speech = (id: string) => JSON.stringify({ event: "transcript.data", data: {
    bot: { id }, recording, transcript, data: {
      participant: { id: 0, name: "<script>private</script>" }, words: [{ text: "outside our budget" }],
    },
  } });
  const body = speech(bot);
  const headers = signed(body);
  const send = (text: string) => localRequest(webhook + "/webhooks/transcript", { method: "POST", body: text, headers });
  assert.equal((await send(body+" ")).status, 401);
  assert.equal((await send(body)).status, 202);
  assert.equal((await send(body)).status, 204);
  const view = (args: object) => fetchView(crm, args);
  assert.deepEqual((await view({ deal, mode:"live" })).moments, []);
  const data = await view(input);
  assert.equal(data.turns.length, 1);
  assert.equal(data.moments[0].topic, "Pricing");
  assert.equal((await view({ deal: other })).turns.length, 0);
  assert.equal((await post(crm, "view", { ...input, deal: other })).status, 400);
  assert.equal((await post(crm, "leave", { ...input, deal: other })).status, 400);
  // Recall can deliver a deletion before the last speech retry. Keep only the other recording in the live buffer.
  const sibling = speech(bot).replace(recording.id, randomUUID()).replace(transcript.id, randomUUID());
  const deliver = (path: string, text: string) => localRequest(webhook + path, { method: "POST", body: text, headers: signed(text) });
  assert.equal((await deliver("/webhooks/transcript", sibling)).status, 202);
  assert.equal((await view(input)).turns.length, 2);
  const deleted = JSON.stringify({ event: "transcript.deleted", data: {
    bot: { id: bot }, recording, transcript, data: { code: "deleted", updated_at: new Date().toISOString() },
  } });
  assert.equal((await deliver("/webhooks/recall", deleted)).status, 202);
  assert.equal((await deliver("/webhooks/transcript", body)).status, 202);
  assert.deepEqual((await view(input)).moments, []);
  assert.equal((await view(input)).turns.length, 1);
  assert.equal((await post(crm, "leave", input)).status, 200);
  assert.ok(posts[1].endsWith("/" + bot + "/leave_call/"));
  assert.doesNotMatch(await readFile(join(dir, "meetings.sqlite"), "utf8"), /outside our budget|<script>|abc-defg-hij/);
  const reopened = await listen(createCrm(new CrmHost(dir, true)));
  const restored = await fetchView(reopened, input);
  assert.equal(restored.session?.botId, bot);
  assert.equal(restored.turns.length, 0);
});

// The room lock alone cannot guard two different links. Simulate two tabs submitting at once, then confirm exactly one bot was paid for on this deal.
test("two different rooms cannot start simultaneous calls on one deal", async () => {
  const crm = await listen(createCrm(new CrmHost(dir, true)));
  const results = await Promise.all([
    post(crm, "join", joinInput()),
    post(crm, "join", { ...joinInput(), url: "https://meet.google.com/xyz-defg-hij" }),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.equal(posts.length, 1);
  assert.equal((await fetchView(crm, { deal })).calls.length, 1);
});

// A replacement during today's call keeps the meeting. Next week's call can use the same link but must have a different occurrence and a fresh session.
test("departure allows an explicit rejoin or a new occurrence on a recurring link", async () => {
  const host = new CrmHost(dir, true);
  const crm = await listen(createCrm(host));
  const webhook = await listen(createApp(dir));
  async function start(rejoin?: string) {
    bot = randomUUID();
    assert.equal((await post(crm, "join", { ...joinInput(), rejoin })).status, 200);
    const current = (await fetchView(crm, { deal })).session;
    assert.ok(current && !current.closed);
    assert.equal(current.botId, bot);
    return current;
  }
  async function finish() {
    const body = JSON.stringify({ event: "bot.call_ended", data: {
      bot: { id: bot }, data: { code: "call_ended", updated_at: new Date().toISOString() },
    } });
    const response = await localRequest(webhook + "/webhooks/recall", { method: "POST", body, headers: signed(body) });
    assert.equal(response.status, 202);
    assert.equal((await fetchView(crm, { deal })).session?.closed, true);
  }
  const first = await start();
  await finish();
  const resumed = await start(first.meetingId);
  assert.equal(first.meetingId, resumed.meetingId);
  assert.notEqual(first.sessionId, resumed.sessionId);
  await finish();
  const next = await start();
  assert.notEqual(first.meetingId, next.meetingId);
  assert.equal((await fetchView(crm, { deal })).calls.length, 3);
  assert.equal(posts.length, 3);

  // The two older sessions appear together even while the next appointment is active. A failure to load remote data must not change their membership.
  const previous = await host.handle("report", { deal, session: first.sessionId });
  assert.ok("sessions" in previous && previous.sessions);
  assert.deepEqual(previous.sessions.map(s => s.sessionId), [first.sessionId, resumed.sessionId]);
  assert.ok(previous.sessions.every(s => s.state === "error"));
});

// Only the regional API receives the workspace token. Storage URLs are scoped to a recording and must never enter report JSON, third-party prompts or SQLite.
test("closed call prefetch, diarization, summary consent and private range playback", async () => {
  const recording = randomUUID(), transcript = randomUUID();
  const prefix = "https://us-west-2-recallai-production-bot-data.s3.amazonaws.com/";
  let metadata: Record<string, string>;
  let downloads = 0, summaries = 0, gets = 0;
  const urls: string[] = [];
  const media = (id: string, path: string) => ({ id, status: { code: "done" },
    data: { download_url: prefix + path + "?private-link" } });
  const words = (text: string, start: number) => ({ text, start_timestamp: { relative: start },
    end_timestamp: { relative: start + 0.25 } });
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(prefix)) {
      urls.push(String(url).split("?")[0]);
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      assert.equal(init?.redirect, "error");
      if (String(url).includes("/movie")) {
        assert.equal(new Headers(init?.headers).get("range"), "bytes=0-2");
        return new Response("mp4", { status: 206, headers: { "content-range": "bytes 0-2/90" } });
      }
      downloads++;
      return Response.json([
        { participant: { id: 9, name: "Sam" }, words: [words("too", 4), words("expensive", 4.5)] },
        { participant: { id: 0, name: "Sam" }, words: [words("hello", 0), words("again", 3)] },
        { participant: null, words: [words("unidentified", 5)] },
      ]);
    }
    assert.ok(new Headers(init?.headers).has("authorization"));
    if (init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      assert.deepEqual(payload.recording_config.video_mixed_mp4, {});
      assert.deepEqual(payload.recording_config.retention, { type: "timed", hours: 168 });
      metadata = payload.metadata;
      return Response.json({ id: bot, status_changes: [] });
    }
    gets++;
    return Response.json({ id: bot, metadata, recordings: [{
      id: recording, status: { code: "done" }, media_shortcuts: {
        transcript: media(transcript, "transcript"), video_mixed: media(randomUUID(), "movie"),
      },
    }] });
  };
  const host = new CrmHost(dir, true, async lines => {
    summaries++;
    assert.equal(lines.length, 4);
    assert.doesNotMatch(JSON.stringify(lines), /private-link|Sam/);
    return "Example draft";
  });
  const crm = await listen(createCrm(host));
  const webhook = await listen(host.meetings.webhookServer());
  const request = { ...joinInput(), hours: 168, video: true };
  assert.equal((await post(crm, "join", { ...request, hours: 0 })).status, 400);
  assert.equal((await post(crm, "join", request)).status, 200);
  const input = { deal, session: request.sessionId, mode: "live" };
  assert.equal((await post(crm, "report", input)).status, 400);
  assert.equal(gets, 0);
  const body = JSON.stringify({ event: "bot.done", data: {
    bot: { id: bot }, data: { code: "done", updated_at: new Date().toISOString() },
  } });
  const signedStatus = () => localRequest(webhook + "/webhooks/recall", { method: "POST", body, headers: signed(body) });
  assert.equal((await signedStatus()).status, 202);
  assert.equal((await signedStatus()).status, 204);
  assert.equal(downloads, 1);
  assert.equal((await post(crm, "report", { ...input, deal: other })).status, 400);
  const result = await host.handle("report", input);
  assert.ok("sessions" in result && result.sessions);
  assert.equal(result.schemaVersion, "1.0");
  assert.deepEqual(result.reference, { customerId: "demo-customer", type: "deal", id: deal });
  assert.equal(result.status, "complete");
  assert.equal(result.wordCount, 5);
  const first = result.sessions[0].recordings[0];
  assert.equal(first.state, "ready");
  assert.equal(first.video, true);
  assert.deepEqual(first.transcript.map(line => line.speakerId), [0,0,9,null]);
  assert.deepEqual(first.transcript.map(line => line.startSeconds), [0,3,4,5]);
  assert.equal(first.speakers.length, 3);
  assert.equal(first.transcript[2].words[1].end, 4.75);
  assert.equal(first.highlights[0].topic, "Pricing");
  assert.doesNotMatch(JSON.stringify(result), /private-link|amazonaws/);
  assert.equal((await post(crm, "summarize", input)).status, 400);
  assert.equal(summaries, 0);
  assert.equal((await post(crm, "summarize", { ...input, consent: true })).status, 200);
  assert.equal(summaries, 1);
  assert.equal(gets, 1);
  assert.equal(downloads, 1);
  const path = "/video/" + deal + "/" + request.sessionId + "/" + recording + "/play";
  const headers = { "sec-fetch-site": "same-origin", range: "bytes=0-2" };
  assert.equal((await localRequest(crm + path)).status, 403);
  assert.equal((await localRequest(webhook + path, { headers })).status, 404);
  assert.equal((await localRequest(crm + path.replace(deal, other), { headers })).status, 400);
  assert.equal(urls.length, 1);
  const stream = await localRequest(crm + path, { headers });
  assert.equal(stream.status, 206);
  assert.equal(await stream.text(), "mp4");
  assert.equal(stream.headers.get("content-range"), "bytes 0-2/90");
  assert.doesNotMatch(await readFile(join(dir, "meetings.sqlite"), "utf8"), /private-link|unidentified|expensive/);
});

// A denied or expired recording must not hide a successful sibling or result in a fetch to an untrusted origin. A manual refresh must rediscover new URLs.
test("partial reports isolate unavailable and malformed downloads", async () => {
  const host = new CrmHost(dir, true);
  const crm = await listen(createCrm(host));
  const request = joinInput();
  const recIds = Array.from({ length: 4 }, () => randomUUID());
  const prefix = "https://recallai-production-bot-data.s3.amazonaws.com/";
  let metadata: Record<string, string>;
  let reads = 0, downloads = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      assert.equal(payload.recording_config.video_mixed_mp4, null);
      assert.equal(payload.recording_config.retention.hours, 24);
      metadata = payload.metadata;
      return Response.json({ id: bot, status_changes: [] });
    }
    if (String(url).startsWith("https://us-west-2.recall.ai/")) {
      reads++;
      return Response.json({ id: bot, metadata, recordings: recIds.map((id,i) => ({
        id, status: { code: "done" }, expires_at: i === 1 ? "2020-01-01T00:00:00Z" : null,
        media_shortcuts: { transcript: { id: randomUUID(), status: { code: "done" },
          data: { download_url: i === 2 ? "https://127.0.0.1/private" : prefix + i } } },
      })) });
    }
    downloads++;
    assert.ok(String(url).startsWith(prefix));
    return Response.json(String(url).endsWith("3") ? [{ words: "broken" }] : []);
  };
  assert.equal((await post(crm, "join", request)).status, 200);
  const webhook = await listen(createApp(dir));
  const body = JSON.stringify({ event: "bot.done", data: {
    bot: { id: bot }, data: { code: "done", updated_at: new Date().toISOString() },
  } });
  await localRequest(webhook + "/webhooks/recall", { method: "POST", body, headers: signed(body) });
  const input = { deal, session: request.sessionId };
  const results = await Promise.all([host.handle("report", input), host.handle("report", input)]);
  const data = results[0];
  assert.ok("sessions" in data && data.sessions);
  assert.equal(data.sessions[0].state, "partial");
  assert.deepEqual(data.sessions[0].recordings.map(r => r.state), ["ready","unavailable","error","error"]);
  assert.equal(reads, 1);
  assert.equal(downloads, 2);
  await host.handle("report", { ...input, refresh: true });
  assert.equal(reads, 2);
});