import type { DeliveryResult, LiveEvent, StatusEvent } from "./events.ts";

// An operator threshold only. Slow delivery can still be the newest known state.
const warningAfterMs = 30_000;

export function warningTag(delayMs: number) {
  return delayMs >= warningAfterMs ? " [WARNING]" : "";
}

export function context(event: StatusEvent | LiveEvent) {
  const bot = event.channel === "live" ? event.botId.slice(0, 8) : event.botId;
  const recording = event.recordingId ? ` rec=${event.recordingId.slice(0, 8)}` : "";
  const transcript = event.transcriptId && event.channel === "dashboard"
    ? ` transcript=${event.transcriptId.slice(0, 8)}` : "";
  return `bot=${bot}${recording}${transcript}`;
}

// Metadata only. Speech and participant names belong exclusively to the
// opt-in interactive display, including when a signed message is replayed.
export function deliveryLine(event: StatusEvent | LiveEvent, result: DeliveryResult, receivedAt: number) {
  const description = `${context(event)} ${event.event}`;
  if (event.channel === "live") {
    return result.duplicate ? `[DUPLICATE] ${description}` : `[LIVE] ${description} | speech hidden`;
  }

  const delay = receivedAt - Date.parse(event.updatedAt);
  const label = result.duplicate ? "[DUPLICATE]" : result.supersededBy ? "[STALE]" : "[STATUS]";
  const reason = result.supersededBy ? ` | superseded by ${result.supersededBy}` : "";
  const warning = warningTag(delay);
  const age = warning ? ` | delayed ${Math.floor(delay / 1000)}s` : "";
  return `${label}${warning} ${description}${reason}${age}`;
}