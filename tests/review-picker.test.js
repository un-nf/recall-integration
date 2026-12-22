import assert from "node:assert/strict";
import test from "node:test";
import { reportChoices } from "../web/review.js";

// The same room can be used for multiple appointments. Group by the meeting ID even when a bot was replaced. Never reorder the live history array.
test("reports keep older meetings and group rejoined sessions by appointment", () => {
  const calls = [
    { meetingId: "tuesday", sessionId: "third", startedAt: 300, closed: true, botId: "c" },
    { meetingId: "monday", sessionId: "second", startedAt: 200, closed: true, botId: "b" },
    { meetingId: "monday", sessionId: "first", startedAt: 100, closed: true, botId: "a" },
  ];
  const original = structuredClone(calls);
  assert.deepEqual(reportChoices(calls), [
    { meetingId: "tuesday", sessionId: "third", startedAt: 300, sessions: 1 },
    { meetingId: "monday", sessionId: "second", startedAt: 100, sessions: 2 },
  ]);
  assert.deepEqual(calls, original);
});

// The latest entry might be active or rejected. Both must leave the earlier report reachable without targeting the active bot for report operations.
test("an active or rejected dispatch cannot hide completed reports", () => {
  const active = { closed:false, botId:"b", meetingId:"next", sessionId:"joining" };
  const rejected = { closed:true, botId:null, meetingId:"failed", sessionId:"rejected" };
  assert.deepEqual(reportChoices([active, rejected]), []);
  const closed = { closed:true, botId:"a", meetingId:"prior", sessionId:"done", startedAt:1 };
  assert.deepEqual(reportChoices([active, rejected, closed]).map(r => r.sessionId), ["done"]);
});