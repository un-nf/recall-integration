import { createApp } from "../server.ts";
import { dispatchBot, type MeetingRequest } from "../meetings/dispatch.ts";
import { requestLeave } from "../meetings/recovery.ts";
import { meetingStatus } from "../meetings/report.ts";
import { demoSegment, ReviewCache, sessionReview, type Summarizer } from "../meetings/review.ts";
import { hash, transaction, statusIdentity } from "../meetings/store.ts";
import { identifier, initializeLinks, listSessions, lookup, MeetingInputError, referenceOf, type Reference } from "../meetings/links.ts";
import { isUuid, parseMeetingUrl } from "../recall/bots.ts";
import { openVideo } from "../recall/media.ts";
import { readPlaybooks, type Fragment, type Playbook } from "../coaching/engine.ts";
import type { LiveEvent, StatusEvent } from "../meetings/events.ts";
import { buildReport, schemaVersion, Subscribers, type LifecycleEvent, type MeetingReport } from "./contracts.ts";
import { LiveStream, snapshot, type CoachingSelection } from "./live.ts";

export { MeetingInputError, type Reference } from "../meetings/links.ts";
export { readPlaybooks, type Playbook, type Fragment } from "../coaching/engine.ts";
export { type Summarizer } from "../meetings/review.ts";
export { schemaVersion, type MeetingEvent, type TranscriptEvent, type CoachingEvent, type LifecycleEvent, type MeetingReport } from "./contracts.ts";
export { snapshot, type CoachingSelection } from "./live.ts";

export interface JoinRequest {
  reference: Reference;
  actorId: string;
  assistantId: string;
  meetingUrl: string;
  sessionId: string;
  rejoin?: string;
  capture?: MeetingRequest["capture"];
}

export class MeetingIntegration {
  private readonly directory: string;
  private readonly live = new LiveStream();
  private readonly reviews = new ReviewCache();
  private readonly statuses = new Subscribers<LifecycleEvent>();
  private readonly completed = new Subscribers<MeetingReport>();
  // This map only suppresses repeat notifications in one process. Across workers, deduplicate by meetingId and latest sessionId so a rejoin can still update the report.
  private readonly delivered = new Map<string, string>();

  readonly onTranscript = this.live.speech.subscribe;
  readonly onCoachingMoment = this.live.coaching.subscribe;
  readonly onStatus = this.statuses.subscribe;
  readonly onMeetingComplete = this.completed.subscribe;

  constructor(directory: string) {
    this.directory = directory;
    initializeLinks(directory);
  }

  // One receiver per workspace. The raw provider payload never crosses the application boundary.
  webhookServer() {
    const server = createApp(this.directory, (event, id) => this.receive(event, id),
      (event, supersededBy) => this.status(event, supersededBy));
    const timer = setInterval(() => this.expire(), 60_000).unref();
    server.once("close", () => clearInterval(timer));
    return server;
  }

  private expire() {
    this.live.expire();
    this.reviews.expire();
  }

  listSessions(reference: Reference) {
    return listSessions(this.directory, reference);
  }

  // Generate a fresh occurrence even on recurring links. A retry supplies the same session UUID. Only an explicit rejoin can extend an existing occurrence.
  async join(input: JoinRequest) {
    const reference = referenceOf(input.reference);
    identifier(input.actorId);
    identifier(input.assistantId);
    if (!isUuid(input.sessionId) || (input.rejoin !== undefined && !isUuid(input.rejoin))) {
      throw new MeetingInputError("Supply a valid session or rejoin UUID.");
    }
    let meetingUrl: string;
    try { meetingUrl = parseMeetingUrl(input.meetingUrl).href; }
    catch { throw new MeetingInputError("Enter a public HTTPS meeting link without embedded credentials."); }
    const sessionId = input.sessionId.toLowerCase();
    const prior = input.rejoin?.toLowerCase();
    if (prior && !this.listSessions(reference).some(c => c.meetingId === prior && c.botId)) {
      throw new MeetingInputError("Unknown meeting for this record.");
    }
    return dispatchBot(this.directory, { customerId: reference.customerId, record: reference,
      actorId: input.actorId, assistantId: input.assistantId, meetingUrl,
      meetingId: prior, sessionId, rejoinOnly: !!prior,
      capture: input.capture ?? { video: false, hours: 24 } });
  }

  private session(reference: Reference, sessionId: string) {
    const call = this.listSessions(reference).find(c => c.sessionId === sessionId);
    if (!call) throw new MeetingInputError("Unknown session for this record.");
    return call;
  }

  async leave(reference: Reference, sessionId: string) {
    const call = this.session(reference, sessionId);
    if (!call.botId || call.closed) throw new MeetingInputError("No active bot on this session.");
    await requestLeave(this.directory, call.botId);
  }

  async video(reference: Reference, sessionId: string, recordingId: string, signal: AbortSignal, range?: string) {
    const call = this.session(reference, sessionId);
    if (!call.closed || !call.botId || !isUuid(recordingId) || this.deleted(call.botId, recordingId)) {
      throw new MeetingInputError("Unknown recording.");
    }
    return openVideo({ ...call, botId: call.botId }, recordingId, signal, range);
  }

  getLive(reference: Reference, sessionId: string, selection?: CoachingSelection) {
    const { meetingId, botId } = this.session(reference, sessionId);
    const status = meetingStatus(this.directory, meetingId).sessions.find(s => s.sessionId === sessionId)!;
    const context = { reference: referenceOf(reference), sessionId, meetingId, botId };
    const view = botId ? this.live.view({ ...context, botId }, selection) : snapshot([], null);
    return { ...context, ...view, botStatus: status.botStatus, outcome: status.outcome,
      recordings: status.recordings, issue: status.issue, retryAt: status.retryAt };
  }

  private deleted(botId: string, recordingId: string, transcriptId?: string) {
    return transaction(this.directory, db => !!db.prepare(`
      SELECT 1 FROM events WHERE botId=? AND recordingId=? AND
        (event='recording.deleted' OR (event='transcript.deleted' AND transcriptId=?))`)
      .get(botId, recordingId, transcriptId ?? null));
  }

  private receive(event: LiveEvent, deliveryId: string) {
    const context = lookup(this.directory, event.botId);
    if (!context || this.deleted(event.botId, event.recordingId, event.transcriptId)) return;
    const { speakerId, speakerName, ...speech } = event.utterance;
    this.live.receive(context, { ...context, schemaVersion, event: "transcript.received", eventId: hash([deliveryId]),
      recordingId: event.recordingId, transcriptId: event.transcriptId,
      data: { participant: { id: speakerId, name: speakerName }, ...speech } });
  }

  private status(event: StatusEvent, supersededBy?: string) {
    const context = lookup(this.directory, event.botId);
    if (!context || supersededBy) return;
    const { updatedAt, subCode, recordingId, transcriptId } = event;
    if (event.event.endsWith(".deleted")) {
      this.reviews.remove(event.botId);
      this.live.remove(context.sessionId, recordingId, transcriptId);
    }
    this.statuses.emit({ ...context, schemaVersion, event: "status.changed", eventId: statusIdentity(event),
      data: { status: event.event, updatedAt, subCode, recordingId, transcriptId } });
    if (!["bot.done", "bot.call_ended", "recording.done", "transcript.done"].includes(event.event)) return;
    void this.finish(context.reference, context.meetingId, event).catch(() =>
      console.warn("[WARNING] Could not load the final report. Retry getReport for this meeting."));
  }

  // Terminal and artifact events can arrive in any order. Share the download with readers and upsert by occurrence when a later rejoin extends it.
  private async finish(reference: Reference, meetingId: string, event: StatusEvent) {
    const calls = this.listSessions(reference).filter(c => c.meetingId === meetingId);
    if (calls.some(c => !c.closed) || this.delivered.get(meetingId) === calls[0].sessionId) return;
    const ready = transaction(this.directory, db => db.prepare(
      "SELECT 1 FROM events WHERE botId=? AND event IN ('bot.done','transcript.done')").get(event.botId));
    if (!ready) return;
    const report = await this.getReport(reference, meetingId, { refresh: event.event === "transcript.done" });
    const latest = this.listSessions(reference).find(c => c.meetingId === meetingId);
    if (report.status !== "complete" || latest?.sessionId !== calls[0].sessionId ||
        this.delivered.get(meetingId) === latest.sessionId) return;
    this.delivered.set(meetingId, latest.sessionId);
    if (this.delivered.size > 1000) this.delivered.delete(this.delivered.keys().next().value!);
    this.completed.emit(report);
  }

  async getReport(reference: Reference, meetingId: string, options: { book?: Playbook; refresh?: boolean } = {}) {
    const ref = referenceOf(reference);
    const calls = this.listSessions(ref).filter(c => c.meetingId === meetingId).reverse();
    if (!calls.length) throw new MeetingInputError("Unknown meeting for this record.");
    const book = options.book && readPlaybooks([options.book])[0];
    const sessions: MeetingReport["sessions"] = [];
    for (const { botId, sessionId, closed } of calls) {
      if (!closed || !botId) {
        sessions.push({ sessionId, botId, state: closed ? "unavailable" : "active", recordings: [] });
        continue;
      }
      try {
        const segments = await this.reviews.get({ botId, sessionId, meetingId }, options.refresh);
        sessions.push({ botId, ...sessionReview(sessionId, segments, book) });
      } catch { sessions.push({ sessionId, botId, state: "error", recordings: [] }); }
    }
    // A deletion may have arrived while a different session was downloading. Suppress stale media even if the provider still lists it.
    for (const session of sessions) {
      for (const media of session.recordings) {
        if (!this.deleted(session.botId!, media.recordingId, media.transcriptId)) continue;
        Object.assign(media, { state: "unavailable", speakers: [], transcript: [], highlights: [], video: false });
        session.state = session.recordings.some(r => r.state === "ready") ? "partial" : "unavailable";
      }
    }
    return structuredClone(buildReport(ref, meetingId, sessions, book));
  }
}

// Build an offline example with the same report contract and downstream rendering as a real call.
export function previewReport(reference: Reference, meetingId: string, sample: Fragment[], book?: Playbook) {
  if (!sample.length) throw new MeetingInputError("Provide at least one sample fragment.");
  const session = sessionReview("demo", [demoSegment(sample)], book);
  return buildReport(referenceOf(reference), meetingId, [{ ...session, botId: null }], book);
}

// Call only from an authorized action. Send evidence to the host's approved adapter without names, signed URLs, CRM notes or provider credentials.
export async function summarizeReport(report: MeetingReport, summarize: Summarizer) {
  if (report.status !== "complete") throw new MeetingInputError("Summary unavailable.");
  const lines = report.sessions.flatMap(s => s.recordings.flatMap(r => r.transcript.map(t =>
    ({ recordingId: r.recordingId, speakerId: t.speakerId, at: t.startSeconds, text: t.text }))));
  if (!lines.length) throw new MeetingInputError("No speech to summarize.");
  const summary = await summarize(lines, AbortSignal.timeout(30_000));
  if (typeof summary !== "string" || !summary.trim() || summary.length > 10000) {
    throw new MeetingInputError("Invalid summary response.");
  }
  return { ...report, summary };
}