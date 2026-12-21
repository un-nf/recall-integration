/** Outbound diagnostics only. The HTTP server never dispatches bots. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAccess, createBot, getBot, leaveBot } from "./bots.ts";

export async function runCommand(args: string[], directory = ".local") {
  const [command, id] = args;
  const savedId = join(directory, "last-bot-id");
  if (command === "check" && args.length === 1) {
    console.log("Recall List Bots HTTP", await checkAccess());
    return;
  }

  if (command === "create" && args.length === 1) {
    const meetingUrl = process.env.RECALL_TEST_MEETING_URL;
    if (!meetingUrl) throw new Error("Set RECALL_TEST_MEETING_URL in .env before creating a bot.");
    await mkdir(directory, { recursive: true });
    const bot = await createBot({ meetingUrl, botName: "Recall Test Recorder" });
    // Print the ID first so a failed local write never requires a second POST.
    console.log("Created Recall bot", bot.id);
    await writeFile(savedId, bot.id, { mode: 0o600 }).catch(() => {
      throw new Error("Could not save the ID. Use npm run bot:get -- <id> with the ID above.");
    });
    return;
  }

  if ((command === "get" || command === "leave") && args.length <= 2) {
    const botId = (id ?? await readFile(savedId, "utf8").catch(() => {
      throw new Error(`Cannot read a saved bot ID. Use npm run bot:${command} -- <id>.`);
    })).trim();
    if (command === "leave") {
      await leaveBot(botId);
      console.log("Recall accepted the leave request for bot", botId);
      console.log(`Run npm run bot:get -- ${botId} to confirm call_ended.`);
      return;
    }
    const bot = await getBot(botId);
    console.log("Recall bot", bot.id);
    if (!bot.status_changes.length) console.log("No status changes yet.");
    for (const change of bot.status_changes) {
      console.log([change.created_at, change.code, change.sub_code].filter(Boolean).join("  "));
    }
    return;
  }

  throw new Error("Use recall:check, bot:create, bot:get or bot:leave. Only get and leave accept a bot ID.");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  runCommand(args).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Recall command failed.");
    if (args[0] === "create") {
      console.error("Check Recall Explorer before retrying. Another create can send a second bot.");
    }
    process.exitCode = 1;
  });
}