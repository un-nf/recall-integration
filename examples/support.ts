import { previewReport, type MeetingIntegration, type MeetingReport, type Reference } from "../src/integration/index.ts";

// A help desk might save only a small activity entry. Upsert it by meetingId when a rejoin extends the same call.
export function activity(report: MeetingReport) {
  return { meetingId: report.meetingId, ticketId: report.reference.id, words: report.wordCount,
    recordings: report.sessions.reduce((sum, session) => sum + session.recordings.length, 0) };
}

// Attach this once for an authorized ticket view. The application decides which words to display and what to keep when the call ends.
export function connectTicket(meetings: MeetingIntegration, ticket: Reference, ui: {
  caption: (speaker: string, text: string) => void;
  upsert: (entry: ReturnType<typeof activity>) => void;
}) {
  const matches = (ref: Reference) => ref.type === "ticket" && ticket.type === ref.type &&
    ticket.customerId === ref.customerId && ticket.id === ref.id;
  const stopSpeech = meetings.onTranscript(({ reference, data }) => {
    if (matches(reference)) return ui.caption(data.participant.name ?? "Unknown speaker", data.text);
  });
  const stopReports = meetings.onMeetingComplete(report => {
    if (matches(report.reference)) return ui.upsert(activity(report));
  });
  return () => { stopSpeech(); stopReports(); };
}

// Offline preview. Only print synthetic data here. Never log a customer's transcript by default.
if (import.meta.main) {
  const reference = { customerId: "example", type: "ticket", id: "T-42" };
  const report = previewReport(reference, "sample-call", [
    { recordingId: "sample", speakerId: 3, speakerName: "Taylor", startSeconds: 1, endSeconds: 3,
      receivedAtMs: 1000, text: "The invite link expired." },
    { recordingId: "sample", speakerId: 1, speakerName: "Jo", startSeconds: 4, endSeconds: 6,
      receivedAtMs: 4000, text: "I can resend it." },
  ]);
  console.log(JSON.stringify({ report, ticketActivity: activity(report) }, null, 2));
}