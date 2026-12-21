/** The terminal and meeting report use the same ordering, including ties
 * within a millisecond. Delivery time never determines the current status.
 */
import { instant } from "./store.ts";

export interface StatusFact {
  event: string;
  updatedAt: string;
}

export const terminal = new Set(["bot.call_ended","bot.done","bot.fatal","recording.done","recording.failed",
  "transcript.done","transcript.failed"]);
const tieBreak = ["bot.joining_call","bot.in_waiting_room","bot.in_call_not_recording",
  "bot.in_call_recording","bot.call_ended","bot.done","bot.fatal"];

export function compare(a: StatusFact, b: StatusFact) {
  return instant(a.updatedAt) - instant(b.updatedAt) ||
    tieBreak.indexOf(a.event) - tieBreak.indexOf(b.event) || a.event.localeCompare(b.event);
}

// History must be sorted and scoped to one bot, recording or transcript.
export function currentFact(history: StatusFact[]) {
  return history.findLast(e => e.event.endsWith(".deleted")) ??
    history.findLast(e => terminal.has(e.event)) ?? history.at(-1);
}

export function current(history: StatusFact[]) {
  return currentFact(history)?.event ?? "unknown";
}

export function supersededBy(incoming: StatusFact, previous: StatusFact[]) {
  // Permission updates have their own timeline during a call. A completed bot
  // supersedes both permission and connection updates. Artifacts are independent.
  const permission = incoming.event.startsWith("bot.recording_permission_");
  const related = previous.filter(f => terminal.has(f.event) ||
    f.event.startsWith("bot.recording_permission_") === permission);
  const winner = currentFact([...related, incoming].sort(compare));
  return winner === incoming ? undefined : winner?.event;
}