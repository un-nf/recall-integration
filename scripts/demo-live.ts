/** Offline preview using synthetic speakers, word times and network delays. */
import { randomUUID } from "node:crypto";
import { parseEvent } from "../src/meetings/events.ts";
import { createLiveDisplay } from "../src/meetings/transcript.ts";

const bot = { id: randomUUID() };
const recording = { id: randomUUID() };
const transcript = { id: randomUUID() };
const display = createLiveDisplay(async () => 0);
const samples = [
  { id: 1, name: "Alex", start: 252, speech: "Would this be outside your budget?", delay: 480 },
  { id: 2, name: "Sam", start: 258, speech: "The price is higher than we expected.", delay: 630 },
];

console.log("Offline preview with simulated speech and delays. No bot or API calls.");
for (const { id, name, start, speech, delay } of samples) {
  const words = speech.split(" ").map((text, i) => ({
    text, start_timestamp: { relative: start + i / 3 }, end_timestamp: { relative: start + (i + 1) / 3 },
  }));
  const received = words[words.length - 1].end_timestamp.relative * 1000 + delay;
  const event = parseEvent("live", {
    event: "transcript.data",
    data: { bot, recording, transcript, data: { participant: { id, name }, words } },
  }, received);
  if (event?.channel !== "live") throw new Error("Expected a live event.");
  display(event);
  await Promise.resolve();
}