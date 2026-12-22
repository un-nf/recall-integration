import type { Playbook } from "../coaching/engine.ts";
import type { Reference } from "../meetings/links.ts";
import type { ReviewSession } from "../meetings/review.ts";

// Version the JSON consumed by applications independently of Recall's webhook format and any browser view.
export const schemaVersion = "1.0";

export interface SessionContext {
  reference: Reference;
  meetingId: string;
  sessionId: string;
  botId: string;
}

interface SessionEvent extends SessionContext {
  schemaVersion: typeof schemaVersion;
  eventId: string;
}

export interface TranscriptEvent extends SessionEvent {
  event: "transcript.received";
  recordingId: string;
  transcriptId: string;
  data: {
    participant: { id: number | null; name: string | null };
    text: string;
    startSeconds: number | null;
    endSeconds: number | null;
    receivedAtMs: number;
  };
}

export interface CoachingEvent extends SessionEvent {
  event: "coaching.moment";
  recordingId: string;
  data: {
    viewerId: string;
    playbookId: string;
    participantId: number;
    startSeconds: number | null;
    topic: string;
    phrase: string;
    prompt: string;
    rationale: string;
  };
}

export interface LifecycleEvent extends SessionEvent {
  event: "status.changed";
  data: { status: string; updatedAt: string; subCode: string | null; recordingId?: string; transcriptId?: string };
}

export interface MeetingReport {
  schemaVersion: typeof schemaVersion;
  reference: Reference;
  meetingId: string;
  status: "complete" | "partial" | "pending" | "unavailable" | "error";
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  wordCount: number;
  playbook: string | null;
  sessions: (ReviewSession & { botId: string | null })[];
  summary: string | null;
}

export type MeetingEvent = TranscriptEvent | CoachingEvent | LifecycleEvent;

// Recording clocks restart on rejoin. Keep speakers, transcript lines and retrospective highlights together under their source recording.
export function buildReport(reference: Reference, meetingId: string, sessions: MeetingReport["sessions"], book?: Playbook): MeetingReport {
  const recordings = sessions.flatMap(s => s.recordings);
  const complete = !!sessions.length && sessions.every(s => s.state === "ready");
  const status = complete ? "complete" : recordings.some(r => r.state === "ready") ? "partial" :
    sessions.some(s => s.state === "error") ? "error" :
    sessions.some(s => s.state === "active" || s.state === "pending") ? "pending" : "unavailable";
  const timed = complete && recordings.length > 0 && recordings.every(r => r.started !== null && r.duration !== null);
  return { schemaVersion, reference, meetingId, status, playbook: book?.name ?? null, sessions, summary: null,
    startedAt: timed ? new Date(Math.min(...recordings.map(r => r.started!))).toISOString() : null,
    endedAt: timed ? new Date(Math.max(...recordings.map(r => r.started! + r.duration! * 1000))).toISOString() : null,
    durationSeconds: timed ? recordings.reduce((sum, r) => sum + r.duration!, 0) : null,
    wordCount: recordings.reduce((n, r) => n + r.speakers.reduce((m, p) => m + p.words, 0), 0),
  };
}

// Each subscriber gets its own JSON-compatible object. A broken application handler cannot interrupt another subscriber or cause a webhook retry.
export class Subscribers<T> {
  private listeners = new Set<(value: T) => unknown>();

  subscribe = (listener: (value: T) => unknown) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // These callbacks run in this process and failures are only logged. For durable delivery, run handlers from a queue, retry failures and make each handler safe to run twice.
  emit(value: T) {
    const failed = () => console.warn("[WARNING] Meeting subscriber failed. Check your application handler.");
    for (const listener of [...this.listeners]) {
      try { void Promise.resolve(listener(structuredClone(value))).catch(failed); }
      catch { failed(); }
    }
  }
}