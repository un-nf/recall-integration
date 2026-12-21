/** Explicit bot controls. The webhook server can also recover an opted-in failed call. */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAccess, getBot, leaveBot } from "./bots.ts";
import { demoRequest, dispatchBot } from "../meetings/dispatch.ts";
import { stopRecovery } from "../meetings/recovery.ts";

export async function runCommand(args: string[], directory = ".local") {
  const [command, argument] = args;
  const savedId = join(directory, "last-bot-id");
  if (command === "check" && args.length === 1) {
    console.log("Recall List Bots HTTP", await checkAccess());
    return;
  }

  if (command === "create") {
    if (args.length !== 1) throw new Error("Run npm run bot:create without a call label.");
    const meetingUrl = process.env.RECALL_TEST_MEETING_URL;
    if (!meetingUrl) throw new Error("Set RECALL_TEST_MEETING_URL in .env before creating a bot.");
    // The example CLI represents one customer and one assistant. The host
    // application supplies these stable IDs from the authenticated session.
    const bot = await dispatchBot(directory, demoRequest(meetingUrl));
    console.log(bot.reused ? "Reused existing Recall bot" : "Recall bot", bot.id);
    await writeFile(savedId, bot.id, { mode: 0o600 }).catch(() => {
      throw new Error("Could not save the ID. Use npm run bot:get -- <id> with the ID above.");
    });
    return;
  }

  if ((command === "get" || command === "leave" || command === "recordings") && args.length <= 2) {
    const botId = (argument ?? await readFile(savedId, "utf8").catch(() => {
      throw new Error(`Cannot read a saved bot ID. Use npm run bot:${command} -- <id>.`);
    })).trim();
    if (command === "leave") {
      await stopRecovery(directory, botId);
      await leaveBot(botId);
      console.log("Recall accepted the leave request for bot", botId);
      console.log(`Run npm run bot:get -- ${botId} to confirm call_ended.`);
      return;
    }
    const bot = await getBot(botId);
    console.log("Recall bot", bot.id);
    if (command === "recordings") {
      if (!bot.recordings?.length) console.log("No recordings returned yet.");
      for (const recording of bot.recordings ?? []) {
        console.log("Recording", recording.id, recording.status);
        console.log("Video available:", recording.videoAvailable);
        console.log("Transcript available:", recording.transcriptAvailable);
      }
      return;
    }
    if (!bot.status_changes.length) console.log("No status changes yet.");
    for (const change of bot.status_changes) {
      console.log([change.created_at, change.code, change.sub_code].filter(Boolean).join("  "));
    }
    return;
  }

  throw new Error("Use recall:check, bot:create, bot:get [id], bot:recordings [id] or bot:leave [id].");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  runCommand(args).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Recall command failed.");
    if (args[0] === "create") {
      console.error("Check Recall Explorer if you are unsure whether the bot joined.");
    }
    process.exitCode = 1;
  });
}