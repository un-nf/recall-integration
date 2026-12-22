import { coach, conversation, readPlaybooks, type Fragment, type Playbook } from "../coaching/engine.ts";
import { identifier } from "../meetings/links.ts";
import { hash } from "../meetings/store.ts";
import { schemaVersion, Subscribers, type CoachingEvent, type SessionContext, type TranscriptEvent } from "./contracts.ts";

export interface CoachingSelection {
  viewerId: string;
  speakerKey: string | null;
  book: Playbook;
}

// A person's role is a viewer choice. Never infer it from a display name, a join order or a matching number in another recording.
export function snapshot(fragments: Fragment[], speakerKey: string | null, book?: Playbook) {
  const turns = conversation(fragments);
  const people = new Map<string, string>();
  for (const turn of turns) {
    if (turn.speakerKey) people.set(turn.speakerKey, turn.speakerName || "Speaker #" + turn.speakerId);
  }
  const target = speakerKey && people.has(speakerKey) ? speakerKey : null;
  return { schemaVersion, turns, target, participants: [...people].map(([key, name]) => ({ key, name })),
    moments: book ? coach(turns, target, book) : [] };
}

interface Buffer {
  touched: number;
  fragments: (Fragment & { transcriptId: string; eventId: string })[];
  selections: Map<string, CoachingSelection>;
  emitted: Set<string>;
}

export class LiveStream {
  // For multiple servers, route speech and viewer selections for a session to the same worker or use a shared cache with the same expiry and deletion rules.
  private buffers = new Map<string, Buffer>();
  readonly speech = new Subscribers<TranscriptEvent>();
  readonly coaching = new Subscribers<CoachingEvent>();

  expire() {
    for (const [key, buffer] of this.buffers) {
      if (Date.now() - buffer.touched >= 30 * 60_000) this.buffers.delete(key);
    }
  }

  remove(sessionId: string, recordingId?: string, transcriptId?: string) {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) return;
    buffer.fragments = buffer.fragments.filter(f => f.recordingId !== recordingId ||
      (transcriptId !== undefined && f.transcriptId !== transcriptId));
    if (!buffer.fragments.length) this.buffers.delete(sessionId);
  }

  receive(context: SessionContext, event: TranscriptEvent) {
    this.expire();
    const { participant, ...speech } = event.data;
    const buffer: Buffer = this.buffers.get(context.sessionId) ??
      { touched: 0, fragments: [], selections: new Map(), emitted: new Set() };
    buffer.touched = Date.now();
    buffer.fragments.push({ ...speech, speakerId: participant.id, speakerName: participant.name,
      recordingId: event.recordingId, transcriptId: event.transcriptId, eventId: event.eventId });
    if (buffer.fragments.length > 500) buffer.fragments.shift();
    this.buffers.set(context.sessionId, buffer);
    this.speech.emit(event);
    for (const selection of [...buffer.selections.values()]) this.evaluate(context, buffer, selection);
  }

  // A viewer can select a speaker after hearing the first objection. Evaluate the existing buffer immediately and new speech even between page refreshes.
  view(context: SessionContext, selection?: CoachingSelection) {
    this.expire();
    const buffer = this.buffers.get(context.sessionId);
    if (!buffer || !selection) return snapshot(buffer?.fragments ?? [], null);
    identifier(selection.viewerId);
    readPlaybooks([selection.book]);
    const result = this.evaluate(context, buffer, selection);
    if (result.target) buffer.selections.set(selection.viewerId, structuredClone(selection));
    else buffer.selections.delete(selection.viewerId);
    return result;
  }

  private evaluate(context: SessionContext, buffer: Buffer, selection: CoachingSelection) {
    const { book, viewerId, speakerKey } = selection;
    const result = snapshot(buffer.fragments, speakerKey, book);
    for (const { turn, ...match } of result.moments) {
      const line = result.turns[turn];
      // The first fragment survives merging. A turn index can change when an earlier utterance arrives.
      if (!line.eventId || line.speakerId === null) continue;
      const eventId = hash([context.sessionId, line.eventId, viewerId, book.id, match.topic]);
      if (buffer.emitted.has(eventId)) continue;
      buffer.emitted.add(eventId);
      if (buffer.emitted.size > 5000) buffer.emitted.delete(buffer.emitted.values().next().value!);
      this.coaching.emit({ ...context, schemaVersion, event: "coaching.moment", eventId, recordingId: line.recordingId,
        data: { viewerId, playbookId: book.id, participantId: line.speakerId, startSeconds: line.startSeconds, ...match } });
    }
    return result;
  }
}