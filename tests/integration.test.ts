import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { connectTicket } from "../examples/support.ts";
import { MeetingIntegration, type MeetingEvent, type MeetingReport } from "../src/integration/index.ts";

const reference = { customerId: "customer-a", type: "ticket", id: "T-42" };
const other = { ...reference, customerId: "customer-b" };
const book = { id: "support", name: "Support", cooldownSeconds: 60, rules: [
  { topic: "Access", phrases: ["link expired"], prompt: "Offer another link.", rationale: "Check expiration." },
] };

// Exercise the public API without a CRM, real credentials or provider requests. Only signed requests to the temporary receiver use the actual network stack.
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ticket-meeting-"));
  const env = process.env, send = globalThis.fetch, secret = Buffer.from("fixture-only");
  const bot = { id: randomUUID() }, recording = { id: randomUUID() }, transcript = { id: randomUUID() };
  const meetings = new MeetingIntegration(dir);
  const server = meetings.webhookServer().listen(0, "127.0.0.1");
  t.after(async () => {
    process.env = env;
    globalThis.fetch = send;
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env = { RECALL_REGION: "us-west-2", RECALL_API_KEY: "fixture-only", RECALL_LIVE_TRANSCRIPTION: "true",
    RECALL_WORKSPACE_VERIFICATION_SECRET: "whsec_" + secret.toString("base64"), PUBLIC_API_BASE_URL: "https://app.example.test" };
  const request = { reference, actorId: "agent", assistantId: "helper", sessionId: randomUUID(),
    meetingUrl: "https://meet.google.com/abc-defg-hij" };
  const storage = "https://us-west-2-recallai-production-bot-data.s3.amazonaws.com/test";
  const line = (text: string, at: number) => ({ participant: { id: 0, name: "Alex" },
    words: text.split(" ").map((word, i) => ({ text: word, start_timestamp: { relative: at + i / 4 }, end_timestamp: { relative: at + (i + 1) / 4 } })) });
  let metadata: object;
  const requests: string[] = [];
  globalThis.fetch = async (url, init) => {
    requests.push(String(init?.method));
    if (init?.method === "POST") {
      metadata = JSON.parse(String(init.body)).metadata;
      return Response.json({ ...bot, status_changes: [] });
    }
    if (String(url) === storage) return Response.json([line("My link expired", 0)]);
    return Response.json({ ...bot, metadata, recordings: [{ ...recording, status: { code: "done" },
      started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:10Z",
      media_shortcuts: { transcript: { ...transcript, status: { code: "done" }, data: { download_url: storage } } } }] });
  };
  const post = async (event: string, speech?: ReturnType<typeof line>, updated_at = new Date().toISOString()) => {
    const data = speech ?? { code: event.split(".")[1], updated_at };
    const body = JSON.stringify({ event, data: { bot, recording, transcript, data } });
    const id = randomUUID(), time = String(Math.floor(Date.now()/1000));
    const mac = createHmac("sha256", secret).update([id,time,body].join(".")).digest("base64");
    const response = await send("http://127.0.0.1:" + address.port + "/webhooks/" + (speech ? "transcript" : "recall"),
      { method: "POST", body, headers: { "webhook-id": id, "webhook-timestamp": time, "webhook-signature": "v1," + mac } });
    return response.status;
  };
  return { dir, meetings, request, requests, post, line, recording };
}

// Two simultaneous retries share one paid create. Durable routing survives restart, while IDs from another tenant or another record type grant no access.
test("ticket ownership and idempotency survive a new integration instance", async t => {
  const { dir, meetings, request, requests } = await setup(t);
  await assert.rejects(meetings.join({ ...request, reference: { ...reference, id: " " } }));
  const [first, retry] = await Promise.all([meetings.join(request), meetings.join(request)]);
  assert.equal(first.meetingId, retry.meetingId);
  assert.equal(first.id, retry.id);
  const reopened = new MeetingIntegration(dir);
  assert.equal(reopened.listSessions(reference)[0].botId, first.id);
  for (const foreign of [other, { ...reference, type: "claim" }, { ...reference, id: "T-43" }]) {
    assert.deepEqual(reopened.listSessions(foreign), []);
    await assert.rejects(reopened.join({ ...request, reference: foreign }));
    await assert.rejects(reopened.leave(foreign, first.sessionId));
    await assert.rejects(reopened.getReport(foreign, first.meetingId));
    assert.throws(() => reopened.getLive(foreign, first.sessionId));
  }
  assert.deepEqual(requests, ["POST"]);
});

// The ticket UI receives live captions and one activity entry. Coaching follows the selected speaker between reads and the completed transcript comes from the final artifact.
test("signed speech, private coaching and completed report work without any CRM code", async t => {
  const { meetings, request, post, line, recording } = await setup(t);
  const events: MeetingEvent[] = [], reports: MeetingReport[] = [], captions: string[] = [], activities: object[] = [];
  const stop = connectTicket(meetings, reference, {
    caption: (speaker, text) => captions.push(speaker + " " + text), upsert: entry => activities.push(entry),
  });
  const unrelated: unknown[] = [];
  connectTicket(meetings, other, { caption: s => unrelated.push(s), upsert: entry => unrelated.push(entry) });
  meetings.onTranscript(e => { e.data.text = "changed by a different subscriber"; });
  meetings.onTranscript(e => events.push(e));
  meetings.onCoachingMoment(e => events.push(e));
  meetings.onStatus(e => events.push(e));
  meetings.onMeetingComplete(report => reports.push(report));
  const { sessionId, meetingId, id } = await meetings.join(request);
  assert.equal(await post("transcript.data", line("My link", 0)), 202);
  assert.equal(await post("transcript.data", line("My link", 0)), 204);
  const selection = { viewerId: "agent", speakerKey: recording.id + ":0", book };
  meetings.getLive(reference, sessionId, selection);
  assert.equal(await post("transcript.data", line("expired", 1)), 202);
  assert.equal(events[2].event, "coaching.moment");
  if (events[2].event === "coaching.moment") assert.equal(events[2].data.viewerId, "agent");
  assert.equal(meetings.getLive(reference, sessionId, selection).moments.length, 1);
  assert.equal(events.length, 3);
  assert.deepEqual(captions, ["Alex My link", "Alex expired"]);
  assert.equal(await post("bot.done"), 202);
  assert.equal(await post("bot.joining_call", undefined, "2026-01-01T00:00:00Z"), 202);
  assert.equal(await post("transcript.done"), 202);
  assert.deepEqual(events.map(e => e.event), ["transcript.received", "transcript.received", "coaching.moment", "status.changed", "status.changed"]);
  for (const event of events) {
    assert.equal(event.schemaVersion, "1.0");
    assert.equal(event.meetingId, meetingId);
    assert.equal(event.sessionId, sessionId);
    assert.equal(event.botId, id);
    assert.deepEqual(event.reference, reference);
  }
  assert.equal(new Set(events.map(e => e.eventId)).size, events.length);
  assert.equal(reports.length, 1);
  const report = await meetings.getReport(reference, meetingId);
  assert.deepEqual(report, reports[0]);
  assert.equal(report.status, "complete");
  assert.equal(report.durationSeconds, 10);
  assert.equal(report.sessions[0].recordings[0].transcript[0].text, "My link expired");
  assert.deepEqual(activities, [{ meetingId, ticketId: "T-42", words: 3, recordings: 1 }]);
  assert.deepEqual(unrelated, []);
  assert.doesNotMatch(JSON.stringify([report, ...events]), /amazonaws|fixture-only|changed by/);
  stop();
  await post("transcript.deleted");
  assert.equal((await meetings.getReport(reference, meetingId)).status, "unavailable");
  assert.equal(meetings.getLive(reference, sessionId).turns.length, 0);
  await post("transcript.data", line("late retry", 9));
  assert.equal(meetings.getLive(reference, sessionId).turns.length, 0);
});