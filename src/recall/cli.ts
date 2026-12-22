/** Explicit bot controls. The webhook server can also recover an opted-in failed call. */
import { setTimeout as wait } from "node:timers/promises";
import { hasDeparted, localCapacity, operations } from "../meetings/operations.ts";
import { releaseBot } from "../meetings/limits.ts";
import { selectedBot, transaction } from "../meetings/store.ts";
import { meetingStatus } from "../meetings/report.ts";
import { checkAccess, getBot } from "./bots.ts";
import { demoRequest, dispatchBot, reconcileBot } from "../meetings/dispatch.ts";
import { requestLeave } from "../meetings/recovery.ts";

export async function runCommand(args: string[], directory = ".local") {
  const [command, argument] = args;
  if ((command === "inventory" || command === "watch") && args.length === 1) {
    const report = await operations(directory);
    console.log(JSON.stringify(report, null, 2));
    if (command === "inventory") return;

    // Follow local webhook updates without polling Recall for lifecycle changes.
    console.log("Watching local reservations and webhook changes. Run npm run bots:status for fresh workspace totals.");
    let previous = JSON.stringify(report.local);
    for (;;) {
      await wait(5000);
      const local = localCapacity(directory);
      const snapshot = JSON.stringify(local);
      if (previous !== snapshot) {
        console.log(JSON.stringify({ checkedAt: new Date().toISOString(), local }, null, 2));
        previous = snapshot;
      }
    }
  }
  if (command === "reconcile") {
    if (args.length !== 3) throw new Error("Run npm run bot:reconcile -- <session-id> <bot-id>.");
    const result = await reconcileBot(directory, argument, args[2]);
    console.log("Verified bot", result.id, "for session", result.sessionId);
    return;
  }
  if (command === "status" && args.length <= 2) {
    console.log(JSON.stringify(meetingStatus(directory, argument), null, 2));
    return;
  }
  if (command === "check" && args.length === 1) {
    console.log("Recall List Bots HTTP", await checkAccess());
    return;
  }

  if (command === "create" || command === "rejoin") {
    if (command === "rejoin" && args.length !== 2) throw new Error("Run npm run bot:rejoin -- <meeting-id>.");
    if (command === "create" && args.length !== 1) throw new Error("Run npm run bot:create without a call label.");
    const meetingUrl = process.env.RECALL_TEST_MEETING_URL;
    if (!meetingUrl) throw new Error("Set RECALL_TEST_MEETING_URL in .env before creating a bot.");
    // The example CLI represents one customer and one assistant. The host application supplies these stable IDs from the authenticated session.
    const bot = await dispatchBot(directory, {
      ...demoRequest(meetingUrl), meetingId: argument, rejoinOnly: command === "rejoin",
    }, true);
    console.log(bot.reused ? "Reused existing Recall bot" : "Recall bot", bot.id);
    console.log("Meeting", bot.meetingId);
    console.log("Session", bot.sessionId);
    return;
  }

  if ((command === "get" || command === "leave" || command === "recordings") && args.length <= 2) {
    const botId = (argument ?? transaction(directory, selectedBot)).trim();
    if (command === "leave") {
      const target = await requestLeave(directory, botId, !argument);
      console.log("Recall accepted the leave request for bot", target);
      console.log(`Run npm run bot:get -- ${target} to confirm call_ended.`);
      return;
    }
    const bot = await getBot(botId);
    // An explicit lookup repairs a slot if the server missed the exit webhook.
    if (hasDeparted(bot.status_changes)) transaction(directory, db => releaseBot(db, bot.id));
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

  throw new Error("Use bots:status, bots:watch, recall:check, meeting:status, bot:create, bot:rejoin, bot:reconcile, bot:get, bot:recordings or bot:leave.");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  runCommand(args).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Recall command failed.");
    if (args[0] === "create" || args[0] === "rejoin") {
      console.error("Check Recall Explorer if you are unsure whether the bot joined.");
    }
    process.exitCode = 1;
  });
}