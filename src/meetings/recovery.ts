/** Only a fresh, confirmed platform failure can replace the current demo bot.
 * A webhook supplies evidence, never a URL or credentials for the replacement.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { getBot, isUuid } from "../recall/bots.ts";
import { demoRequest, latestAttempt, readOperation, roomFolder, startAttempt } from "./dispatch.ts";
import type { StatusEvent } from "./events.ts";

const transient = new Set([
  "google_meet_internal_error", "zoom_connection_failed",
  "microsoft_teams_internal_error", "microsoft_teams_call_dropped",
]);
const delays = [5_000, 15_000];
const recovering = new Set<string>();

export async function stopRecovery(directory: string, botId: string) {
  if (!isUuid(botId)) throw new Error("Provide a valid Recall bot UUID.");
  const folder = join(directory, "stopped");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, botId.toLowerCase()), "", { mode: 0o600 });
}

export async function recoverBot(directory: string, event: StatusEvent, pause = (ms: number) => wait(ms)) {
  const meetingUrl = process.env.RECALL_TEST_MEETING_URL;
  if (process.env.RECALL_AUTO_RECOVERY !== "true" || !meetingUrl || event.event !== "bot.fatal" ||
      !event.subCode || !transient.has(event.subCode) ||
      Math.abs(Date.now() - Date.parse(event.updatedAt)) > 120_000) return;

  const folder = roomFolder(directory, demoRequest(meetingUrl));
  const stopped = join(directory, "stopped", event.botId);
  if (!existsSync(folder) || existsSync(stopped) || recovering.has(folder)) return;
  recovering.add(folder);
  try {
    const current = await latestAttempt(folder);
    if (current.id !== event.botId) return;
    const entry = await readOperation(current.path + ".json");
    if (!entry.recoverable || entry.replacements >= delays.length) return;
    await pause(delays[entry.replacements]);

    const lastBot = join(directory, "last-bot-id");
    const stillCurrent = async () => !existsSync(stopped) &&
      (await readFile(lastBot, "utf8")).trim() === event.botId &&
      (await latestAttempt(folder)).id === event.botId;
    if (!await stillCurrent()) return;
    const bot = await getBot(event.botId);
    const fatal = bot.status_changes.findLast(change => change.code === "fatal");
    if (!fatal || fatal.sub_code !== event.subCode ||
        Math.abs(Date.now() - Date.parse(fatal.created_at)) > 120_000 ||
        bot.status_changes.some(change => ["call_ended", "recording_permission_denied"].includes(change.code)) ||
        !await stillCurrent()) return;

    const next = join(folder, String(current.sequence + 1));
    const replacement = await startAttempt(next, meetingUrl, entry);
    if ((await readFile(lastBot, "utf8")).trim() === event.botId) {
      await writeFile(lastBot, replacement.id, { mode: 0o600 });
    }
    return replacement.id;
  } finally {
    recovering.delete(folder);
  }
}