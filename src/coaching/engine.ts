/** Pure, provider-independent scoring. Evaluate the same conversation for each authorized viewer using their own prospect and playbook. No network or storage. */
import type { Utterance } from "../meetings/transcript.ts";

export type Fragment = Utterance & { recordingId: string; eventId?: string };
export type Turn = Fragment & { speakerKey: string | null };
export interface Rule {
  topic: string;
  phrases: string[];
  prompt: string;
  rationale: string;
}
export interface Playbook {
  id: string;
  name: string;
  cooldownSeconds: number;
  rules: Rule[];
}

const clean = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= 500;

export function readPlaybooks(value: unknown): Playbook[] {
  const ids = new Set<string>();
  if (!Array.isArray(value) || !value.length) throw new Error("Supply at least one playbook.");
  for (const book of value) {
    if (!book || !clean(book.id) || ids.has(book.id) || !clean(book.name) ||
        !Number.isSafeInteger(book.cooldownSeconds) || book.cooldownSeconds < 0 ||
        !Array.isArray(book.rules) || !book.rules.length) throw new Error("Invalid playbook or duplicate ID.");
    ids.add(book.id);
    for (const rule of book.rules) {
      if (!rule || !clean(rule.topic) || !clean(rule.prompt) || !clean(rule.rationale) ||
          !Array.isArray(rule.phrases) || !rule.phrases.length ||
          !rule.phrases.every((phrase: unknown) => clean(phrase) && normalize(phrase))) {
        throw new Error("Each rule needs a topic, phrases, prompt and rationale.");
      }
    }
  }
  return value;
}

// Preserve the recording boundary. A rejoining bot can assign the same numeric speaker ID to a different person. Names alone are never a reliable identity.
export function conversation(fragments: Fragment[]): Turn[] {
  const streams = new Map<string, Fragment[]>();
  for (const f of fragments) {
    if (!streams.has(f.recordingId)) streams.set(f.recordingId, []);
    streams.get(f.recordingId)!.push(f);
  }
  const turns: Turn[] = [];
  for (const stream of streams.values()) {
    // Missing timestamps break continuity. Preserve those fragments in place and reorder only runs that share a known clock.
    for (let i = 0; i < stream.length;) {
      if (stream[i].startSeconds === null) { i++; continue; }
      let end = i + 1;
      while (end < stream.length && stream[end].startSeconds !== null) end++;
      const run = stream.slice(i, end).sort((a,b) => a.startSeconds! - b.startSeconds!);
      stream.splice(i, run.length, ...run);
      i = end;
    }
    for (const f of stream) {
      const speakerKey = f.speakerId === null ? null : f.recordingId + ":" + f.speakerId;
      const previous = turns.at(-1);
      // Tune this gap for the host's conversation style. Never bridge another speaker's words or combine a long discussion into a single objection.
      if (speakerKey && previous?.speakerKey === speakerKey && previous.startSeconds !== null &&
          previous.endSeconds !== null && f.startSeconds !== null && f.endSeconds !== null &&
          f.startSeconds - previous.endSeconds <= 3 && f.endSeconds - previous.startSeconds <= 20) {
        previous.text += " " + f.text;
        previous.endSeconds = Math.max(previous.endSeconds, f.endSeconds);
        previous.speakerName ??= f.speakerName;
      } else {
        turns.push({ ...f, speakerKey });
      }
    }
  }
  return turns;
}

function normalize(input: string) {
  return input.normalize("NFKC").toLowerCase().replace(/[’']/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function coach(turns: Turn[], prospect: string | null, book: Playbook) {
  const moments: { turn: number; topic: string; phrase: string; prompt: string; rationale: string }[] = [];
  const previous = new Map<string, number>();
  if (!prospect) return moments;
  turns.forEach((line, turn) => {
    if (line.speakerKey !== prospect) return;
    const text = " " + normalize(line.text) + " ";
    const time = line.startSeconds ?? line.receivedAtMs / 1000;
    // Several final deliveries may merge into one turn. Keep a later objection visible even if the same speaker raised another topic without pausing.
    const hits = book.rules.flatMap(rule => {
      const matches = rule.phrases.map(phrase => ({
        phrase, index: text.indexOf(" " + normalize(phrase) + " "),
      })).filter(m => m.index >= 0).sort((a, b) => a.index - b.index);
      return matches.length ? [{ rule, ...matches[0] }] : [];
    }).sort((a, b) => a.index - b.index);
    const seen = new Set<string>();
    for (const { rule, phrase } of hits) {
      if (seen.has(rule.topic)) continue;
      seen.add(rule.topic);
      const key = rule.topic + (line.startSeconds === null ? ":receipt" : ":recording");
      if (time - (previous.get(key) ?? -Infinity) < book.cooldownSeconds) continue;
      previous.set(key, time);
      moments.push({ turn, topic: rule.topic, phrase, prompt: rule.prompt, rationale: rule.rationale });
    }
  });
  return moments;
}