/** Post-call artifacts are separate from the live buffer and webhook ledger. Keep sensitive text in RAM. Rehydrate from Recall on demand after restart. */
import { coach, conversation, type Fragment, type Playbook } from "../coaching/engine.ts";
import { downloadTranscript, expired, recordings, type MediaOwner } from "../recall/media.ts";

type FinalLine = Awaited<ReturnType<typeof downloadTranscript>>[number];
interface Segment {
  recordingId: string;
  transcriptId?: string;
  started: number | null;
  expires: number | null;
  duration: number | null;
  video: boolean;
  state: "ready" | "pending" | "unavailable" | "error";
  lines: FinalLine[];
}

// Some final files contain a whole monologue in one array. Split long runs at word boundaries so search, highlights and playback can land near a phrase.
function readable(lines: FinalLine[]) {
  return lines.flatMap(line => {
    if (line.words.length < 2 || line.words.some(w => w.start === null || w.end === null)) return [line];
    const result: FinalLine[] = [];
    let first = 0;
    for (let i = 1; i <= line.words.length; i++) {
      const words = line.words;
      if (i < words.length && words[i].start! - words[i-1].end! < 2 &&
          words[i].start! - words[first].start! < 25) continue;
      const part = words.slice(first, i);
      result.push({ ...line, words: part, startSeconds: part[0].start, endSeconds: part.at(-1)!.end,
        text: part.map(w => w.text.trim()).join(" ").replace(/\s+([,.!?;:])/g, "$1").trim() });
      first = i;
    }
    return result;
  }).sort((a,b) => (a.startSeconds ?? Infinity) - (b.startSeconds ?? Infinity));
}

async function load(owner: MediaOwner) {
  const segments: Segment[] = [];
  for (const recording of await recordings(owner)) {
    const { recordingId, started, duration, expires, transcript, video } = recording;
    const unavailable = expired(recording);
    const segment: Segment = { recordingId, transcriptId: transcript.id, started, duration, expires,
      video: !!video.open && !unavailable, state: "pending", lines: [] };
    if (unavailable || ["failed", "deleted", "missing"].includes(transcript.status ?? "")) {
      segment.state = "unavailable";
    } else if (transcript.open) {
      try {
        segment.lines = readable(await downloadTranscript(recording));
        segment.state = "ready";
      } catch {
        // A corrupt or expired artifact must not hide other recordings.
        segment.state = "error";
      }
    }
    segments.push(segment);
  }
  return segments;
}

export class ReviewCache {
  private entries = new Map<string, { until: number; value: Promise<Segment[]> }>();

  remove(id: string) { this.entries.delete(id); }

  expire() {
    for (const [key, entry] of this.entries) if (entry.until <= Date.now()) this.remove(key);
  }

  get(owner: MediaOwner, refresh = false) {
    this.expire();
    const id = owner.botId;
    const current = this.entries.get(id);
    if (current && (!refresh || current.until === Infinity)) return current.value;
    // Concurrent dashboard events and CRM reads share one in-flight request.
    const entry = { until: Infinity, value: load(owner) };
    this.entries.set(id, entry);
    entry.value.then(segments => {
      const ready = segments.length && segments.every(s => s.state === "ready");
      entry.until = Math.min(Date.now() + (ready ? 30 * 60_000 : 5000),
        ...segments.map(s => s.expires ?? Infinity));
      if (this.entries.size > 12) {
        for (const [key, item] of this.entries) {
          if (item.until !== Infinity && key !== id) { this.remove(key); break; }
        }
      }
    }, () => { if (this.entries.get(id) === entry) this.remove(id); });
    return entry.value;
  }
}

export function demoSegment(sample: Fragment[]): Segment {
  return { recordingId: sample[0].recordingId, started: null, duration: null, expires: null,
    video: false, state: "ready", lines: sample.map(f => ({ ...f, words: [] })) };
}

export function reviewSegment(segment: Segment, book?: Playbook) {
  const { lines, ...media } = segment;
  const speakers = new Map<number | null, { id: number | null; name: string; words: number }>();
  const transcript = lines.map(({ speakerId, speakerName, text, startSeconds, endSeconds, words }) => {
    const name = speakerName || (speakerId === null ? "Unknown speaker" : "Speaker #" + speakerId);
    const speaker = speakers.get(speakerId) ?? { id: speakerId, name, words: 0 };
    speaker.words += words.length || text.split(/\s+/).length;
    if (speakerName) speaker.name = speakerName;
    speakers.set(speakerId, speaker);
    return { speakerId, name, startSeconds, endSeconds, text, words };
  });
  // Review both sides of the conversation. These are phrase matches, not a claim about buyer intent, advice actually shown live or agreed next steps.
  const topics = new Map<string, { topic: string; phrase: string; at: number | null; text: string; name: string }>();
  if (book) for (const turn of conversation(lines)) {
    for (const hit of coach([turn], turn.speakerKey, book)) {
      const key = turn.speakerKey + ":" + hit.topic;
      if (!topics.has(key)) topics.set(key, { topic: hit.topic, phrase: hit.phrase,
        at: turn.startSeconds, name: turn.speakerName || "Speaker #" + turn.speakerId, text: turn.text });
    }
  }
  return { ...media, speakers: [...speakers.values()], highlights: [...topics.values()], transcript };
}

export interface ReviewSession {
  sessionId: string;
  state: "active" | "unavailable" | "error" | "pending" | "ready" | "partial";
  recordings: ReturnType<typeof reviewSegment>[];
}

export function sessionReview(sessionId: string, segments: Segment[], book?: Playbook): ReviewSession {
  const recordings = segments.map(segment => reviewSegment(segment, book));
  const ready = recordings.filter(r => r.state === "ready").length;
  return { sessionId, recordings, state: !recordings.length ? "pending" :
    ready === recordings.length ? "ready" : ready ? "partial" :
    recordings.some(r => r.state === "error") ? "error" :
    recordings.some(r => r.state === "pending") ? "pending" : "unavailable" };
}

// Optional adapter. Pass only transcript evidence and local source references. Validate the generated text in the adapter. Keep credentials on the server.
export type Summarizer = (lines: ReadonlyArray<{
  recordingId: string; speakerId: number | null; at: number | null; text: string;
}>, signal: AbortSignal) => Promise<string>;