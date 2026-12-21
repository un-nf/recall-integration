import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseEvent } from "../../src/meetings/events.ts";
import { createLiveDisplay, formatUtterance, readUtterance } from "../../src/meetings/transcript.ts";
import { WebhookError } from "../../src/recall/webhooks.ts";

const words = [
  { text: "Hello", start_timestamp: { relative: 62.1 }, end_timestamp: { relative: 62.4 } },
  { text: "there", start_timestamp: { relative: 62.5 }, end_timestamp: { relative: 62.7 } },
  { text: "!", start_timestamp: { relative: 62.7 }, end_timestamp: { relative: 62.75 } },
];

test("formats speaker zero, relative time and delay without terminal escape sequences", () => {
  const participant = { id: 0, name: "Alex\n\x1b[2JSmith" };
  const line = readUtterance({ participant, words }, 64_000);
  assert.equal(line.startSeconds, 62.1);
  assert.equal(line.endSeconds, 62.75);
  assert.equal(formatUtterance(line, 1000), "[01:02] Alex Smith (#0)  |  Hello there!  |  ~250 ms");
  assert.match(formatUtterance(line, 2000), /timing unavailable/);
});

test("missing speaker, missing last timestamp or missing clock never implies a role or delay", () => {
  const line = readUtterance({ words: [...words, { text: "\r\nnext", end_timestamp: null }] }, 64_000);
  assert.equal(line.endSeconds, null);
  assert.equal(formatUtterance(line, 0), "[01:02] Speaker  |  Hello there! next  |  timing unavailable");
  const anonymous = readUtterance({ participant: { id: 9, name: null }, words: [{ text: "Yes" }] }, 0);
  assert.equal(formatUtterance(anonymous), "[--:--] Speaker (#9)  |  Yes  |  timing unavailable");
});

test("invalid live fields are rejected before display", () => {
  for (const bad of [
    { participant: { id: "1" }, words }, { participant: { name: 4 }, words },
    { words: [] }, { words: [{ text: false }] }, { words: [{ text: "  " }] },
    { words: [{ text: "x", end_timestamp: { relative: -2 } }] },
    { words: [{ text: "x", start_timestamp: { relative: 8 }, end_timestamp: { relative: 2 } }] },
  ]) {
    assert.throws(() => readUtterance(bad, 0), WebhookError);
  }
});

test("speech appears immediately and each recording gets its own clock lookup", async () => {
  const bot = { id: randomUUID() };
  const recording = { id: randomUUID() };
  const transcript = { id: randomUUID() };
  const event = parseEvent("live", {
    event: "transcript.data", data: { bot, recording, transcript, data: { words } },
  }, 64_000);
  assert.ok(event?.channel === "live");
  const lines: string[] = [];
  const requests: string[][] = [];
  const show = createLiveDisplay(async (botId, recordingId) => {
    requests.push([botId, recordingId]);
    if (recordingId !== recording.id) throw new Error("private error");
    return 1000;
  }, line => lines.push(line));

  show(event);
  assert.match(lines[0], /Hello there!/);
  await setImmediate();
  assert.match(lines[1], /~250 ms/);
  show(event);
  assert.match(lines[2], /Hello there!.*~250 ms/);
  const otherId = randomUUID();
  show({ ...event, recordingId: otherId });
  assert.match(lines[3], /Hello there!.*timing pending/);
  await setImmediate();
  assert.match(lines[4], /without timing/);
  assert.deepEqual(requests, [[bot.id, recording.id], [bot.id, otherId]]);
  assert.doesNotMatch(lines.join(" "), /private error/);
});