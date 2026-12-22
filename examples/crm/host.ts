import { readFileSync } from "node:fs";
import { MeetingIntegration, MeetingInputError as InputError, previewReport, readPlaybooks, snapshot,
  summarizeReport, type Reference, type Summarizer } from "../../src/integration/index.ts";
import { crmStorage } from "./storage.ts";
import { deals, example, type Deal } from "./deals.ts";

export { InputError };
type Input = Record<string, unknown>;
const books = readPlaybooks(JSON.parse(readFileSync(new URL("../playbooks/sales.json", import.meta.url), "utf8")));

// These are the example app's choices. In your backend, derive the account and viewer from authentication and look up the authorized record.
const customerId = "demo-customer", viewerId = "demo-user";
const reference = (deal: Deal) => ({ customerId, type: "deal", id: deal.id });

export class CrmHost {
  private readonly storage: ReturnType<typeof crmStorage>;
  readonly live: boolean;
  readonly meetings: MeetingIntegration;
  // For multiple servers, publish refresh signals through a shared channel so the server holding the viewer's connection can forward updates after checking access to the deal.
  readonly updates = new Set<(dealId: string) => void>();
  private summarize?: Summarizer;

  constructor(directory: string, live: boolean, summarize?: Summarizer) {
    this.summarize = summarize;
    this.live = live;
    this.meetings = new MeetingIntegration(directory);
    this.storage = crmStorage(directory, customerId, live);

    // Refresh only the affected deal. A production host should route each prompt to the signed-in viewer's private channel.
    const refresh = ({ reference: ref }: { reference: Reference }) => {
      if (ref.customerId === customerId && ref.type === "deal") this.changed(ref.id);
    };
    this.meetings.onTranscript(refresh);
    this.meetings.onStatus(refresh);
    this.meetings.onCoachingMoment(event => { if (event.data.viewerId === viewerId) refresh(event); });
    this.meetings.onMeetingComplete(refresh);
  }

  private changed(dealId: string) {
    for (const notify of this.updates) notify(dealId);
  }

  async video(dealId: string, sessionId: string, recordingId: string, signal: AbortSignal, range?: string) {
    const deal = deals.find(d => d.id === dealId);
    if (!this.live || !deal) throw new InputError("Unknown recording.");
    return this.meetings.video(reference(deal), sessionId, recordingId, signal, range);
  }

  private async join(deal: Deal, input: Input) {
    if (!this.live || input.consent !== true || typeof input.url !== "string" || typeof input.sessionId !== "string") {
      throw new InputError("Enable live mode, supply a link and confirm everyone consents.");
    }
    const sessionId = input.sessionId.toLowerCase();
    const hours = input.hours === undefined ? 24 : input.hours;
    const video = input.video === undefined ? false : input.video;
    if ((hours !== 24 && hours !== 168) || typeof video !== "boolean") {
      throw new InputError("Choose a valid media retention period and capture mode.");
    }
    const calls = this.meetings.listSessions(reference(deal));
    if (calls.some(c => !c.closed && c.sessionId !== sessionId)) {
      throw new InputError("Resolve the existing call on this deal before starting another.");
    }
    if (input.rejoin !== undefined && typeof input.rejoin !== "string") throw new InputError("Unknown meeting for this deal.");
    return this.meetings.join({ reference: reference(deal), actorId: viewerId, assistantId: "sales-coach",
      meetingUrl: input.url, sessionId, rejoin: input.rejoin || undefined, capture: { video, hours } });
  }

  async handle(action: string, input: Input) {
    if (action === "catalog") return {
      live: this.live, canSummarize: !!this.summarize, deals, books: books.map(({ id, name, cooldownSeconds, rules }) => ({
        id, name, cooldownSeconds, rules: rules.map(({ topic, phrases }) => ({ topic, phrases })),
      })),
    };
    const deal = deals.find(d => d.id === input.deal);
    if (!deal) throw new InputError("Unknown deal.");
    // Practice runs the real matching rules in isolation. Never append the test phrase to a session, consume a live cooldown or persist it in a note.
    if (action === "practice") {
      const book = books.find(b => b.id === input.book);
      if (!book || typeof input.text !== "string" || !input.text.trim() || input.text.length > 500) {
        throw new InputError("Choose a playbook and enter up to 500 characters.");
      }
      const preview = snapshot([{ text: input.text, recordingId: "practice", speakerId: 1,
        speakerName: null, startSeconds: 0, endSeconds: 1, receivedAtMs: 0 }], "practice:1", book);
      return { preview: preview.moments };
    }
    if (action === "note") {
      if (typeof input.note !== "string" || input.note.length > 2000) throw new InputError("Invalid note.");
      const note = input.note.trim();
      this.storage.saveNote(deal.id, note);
      this.changed(deal.id);
      return { note };
    }
    // Two open tabs may submit different room links for the same deal. Serialize that business decision before taking the dispatcher's separate room lock.
    if (action === "join") {
      const result = await this.storage.withDealLock(deal.id, () => this.join(deal, input));
      this.changed(deal.id);
      return result;
    }
    const calls = this.live ? this.meetings.listSessions(reference(deal)) : [];
    const selected = input.session ? calls.find(c => c.sessionId === input.session) : calls[0];
    if (input.session && !selected) throw new InputError("Unknown session for this deal.");
    if (action === "leave") {
      if (!input.session || !selected?.botId || selected.closed) throw new InputError("No active bot on this deal.");
      await this.meetings.leave(reference(deal), selected.sessionId);
      this.changed(deal.id);
      return { accepted: true };
    }
    const book = books.find(b => b.id === input.book) ?? books[0];
    if (action === "report" || action === "summarize") {
      const sample = input.mode === "demo";
      if (!sample && (!input.session || !selected?.closed)) throw new InputError("Select a closed session.");
      const meetingId = sample ? "demo-" + deal.id : selected!.meetingId;
      const report = sample ? previewReport(reference(deal), meetingId, example(deal), book)
        : await this.meetings.getReport(reference(deal), meetingId, { book, refresh: input.refresh === true });
      if (action === "report") return report;
      if (!this.live || !this.summarize || input.consent !== true || sample) throw new InputError("Summary unavailable.");
      const { summary } = await summarizeReport(report, this.summarize);
      return { summary };
    }
    if (action !== "view") throw new InputError("Unknown CRM action.");
    const demo = input.mode === "demo";
    const sample = example(deal);
    const steps = sample.length;
    const count = typeof input.count === "number" ? Math.max(0, Math.min(input.count, steps)) : 7;
    const session = demo ? undefined : selected;
    const speakerKey = demo && input.prospect === undefined ? "demo-" + deal.id + ":2"
      : typeof input.prospect === "string" ? input.prospect : null;
    const view = session ? this.meetings.getLive(reference(deal), session.sessionId, { viewerId, speakerKey, book })
      : snapshot(demo ? sample.slice(0, count) : [], speakerKey, book);
    return { ...view, note: this.storage.readNote(deal.id), book: book.id, prospect: view.target, steps, count, calls, session };
  }
}