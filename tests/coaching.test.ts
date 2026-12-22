import assert from "node:assert/strict";
import test from "node:test";
import { coach, conversation, readPlaybooks, type Fragment } from "../src/coaching/engine.ts";

const book = readPlaybooks([{ id: "sales", name: "Sales", cooldownSeconds: 45, rules: [
  { topic: "Budget", phrases: ["outside our budget", "kind of expensive"], prompt: "Cost or timing?", rationale: "Find the constraint." },
  { topic: "Timing", phrases: ["next quarter"], prompt: "When?", rationale: "Find a date." },
] }])[0];

function fragment(start: number, text: string, speakerId: number | null = 0, recordingId = "first"): Fragment {
  return { text, speakerId, recordingId, startSeconds: start, endSeconds: start+1,
    speakerName: "Same name", receivedAtMs: start*1000+1200 };
}

// Webhook fragments can arrive in reverse order. Match the complete phrase once for the prospect, even when the rep uses the same words and display name.
test("fragmented objections are ordered, grouped and scoped to the chosen participant", () => {
  const turns = conversation([
    fragment(1, "Outside our budget?", 2), fragment(7, "expensive to me."), fragment(5, "It sounds kind of"),
  ]);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].text, "It sounds kind of expensive to me.");
  assert.deepEqual(coach(turns, null, book), []);
  assert.deepEqual(coach(turns, "first:0", book).map(m => m.turn), [1]);
  assert.deepEqual(coach(turns, "first:2", book).map(m => m.turn), [0]);
});

// Never manufacture an objection by combining two people, two sessions, missing timestamps or speech separated by a long pause.
test("context resets across uncertain boundaries", () => {
  const first = fragment(1, "outside our");
  for (const tail of [
    [fragment(3, "budget", 1)], [fragment(3, "budget", 0, "second")],
    [fragment(15, "budget")], [fragment(2, "hmm", null), fragment(4, "budget")],
    [{ ...fragment(3, "budget"), startSeconds: null }],
  ]) {
    assert.equal(coach(conversation([first, ...tail]), "first:0", book).length, 0);
  }
});

// Literal word boundaries avoid matching "budgeting". A rep can get a new topic during cooldown and another budget prompt once the interval expires.
test("rules handle punctuation, whole words, topic cooldown and repeated scoring", () => {
  const turns = conversation([fragment(1, "Outside our budgeting"), fragment(8, "OUTSIDE, our budget!"),
    fragment(18, "outside our budget"), fragment(29, "next quarter"), fragment(53, "outside our budget")]);
  const expected = coach(turns, "first:0", book);
  assert.deepEqual(expected.map(m => m.turn), [1,3,4]);
  assert.deepEqual(coach(turns, "first:0", book), expected);
});

// A solo tester can say both objections in one breath. A later topic should appear even when the first rule in the JSON is mentioned last.
test("merged speech keeps distinct topics in conversation order", () => {
  const turns = conversation([fragment(1, "Next quarter might work."),
    fragment(3, "It sounds kind of expensive, outside our budget.")]);
  assert.equal(turns.length, 1);
  const hits = coach(turns, "first:0", book);
  assert.deepEqual(hits.map(m => m.topic), ["Timing", "Budget"]);
  assert.equal(hits[1].phrase, "kind of expensive");
});

// Client teams edit the JSON playbook directly. Fail during startup rather than silently disabling prompts or matching blank phrases on every line.
test("invalid configuration and duplicate playbooks are rejected", () => {
  for (const value of [null, [], [book, book], [{ ...book, cooldownSeconds: -1 }],
    [{ ...book, rules: [{ ...book.rules[0], phrases: ["..."] }] }]]) {
    assert.throws(() => readPlaybooks(value));
  }
});