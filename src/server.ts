/** One server, two subscriptions. Dashboard events report lifecycle changes. Per-bot real-time endpoints deliver speech. Neither endpoint serves private data. */
import { createServer, type IncomingMessage } from "node:http";
import { recallRegion } from "./config.ts";
import { createLiveDisplay } from "./meetings/transcript.ts";
import { deliveryLine } from "./meetings/logging.ts";
import { parseEvent, saveDelivery, type LiveEvent, type StatusEvent } from "./meetings/events.ts";
import { recoverBot, recentFailures } from "./meetings/recovery.ts";
import { verifyWebhook, WebhookError } from "./recall/webhooks.ts";

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new WebhookError(413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleStatus(directory: string, event: StatusEvent) {
  const id = await recoverBot(directory, event);
  if (id) console.log("Replacement bot", id);
}

export function createApp(directory = ".local", onLive?: (event: LiveEvent, deliveryId: string) => void,
    onStatus?: (event: StatusEvent, supersededBy?: string) => void) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    // Match the status path to the Recall dashboard and the transcript path to liveRecordingConfig() in src/config.ts.
    const channel = request.url === "/webhooks/recall" ? "dashboard"
      : request.url === "/webhooks/transcript" ? "live" : undefined;
    if (!channel || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }

    try {
      const raw = await readBody(request);
      const receivedAtMs = Date.now();
      const id = verifyWebhook(channel, request.headers, raw);
      let value: unknown;
      try {
        value = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new WebhookError(400);
      }
      const event = parseEvent(channel, value, receivedAtMs);
      if (!event) {
        response.writeHead(204).end();
        return;
      }
      const result = saveDelivery(directory, id, event, receivedAtMs);
      // For durable delivery, acknowledge only after saveDelivery commits both the event and the outbox entry. A worker can then retry delivery even if this process exits.
      response.writeHead(result.duplicate ? 204 : 202).end();
      if (!result.duplicate && event.channel === "live" && onLive) {
        onLive(event, id);
        return;
      }
      console.log(deliveryLine(event, result, receivedAtMs));
      if (result.duplicate) return;
      if (event.channel === "dashboard" && event.event === "bot.fatal") {
        // Never delay the acknowledgement for a timer or outbound API request.
        void handleStatus(directory, event).catch(() => {
          console.error("Recovery could not be confirmed. Check Recall Explorer for bot", event.botId);
        });
      }
      if (event.channel === "dashboard") onStatus?.(event, result.supersededBy);
    } catch (error) {
      if (response.headersSent) {
        console.error("Could not display the accepted webhook.");
        return;
      }
      const status = error instanceof WebhookError ? error.status : 500;
      if (status >= 500) console.error("Webhook unavailable. Check signing configuration and local storage.");
      response.writeHead(status).end();
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000);
  const region = process.env.RECALL_REGION ? recallRegion() : "unset (local health check only)";
  const showLive = process.env.RECALL_LIVE_TRANSCRIPTION === "true" && process.stdout.isTTY;
  createApp(".local", showLive ? createLiveDisplay() : undefined).listen(port, "127.0.0.1", () => {
    if (process.env.RECALL_AUTO_RECOVERY === "true") {
      for (const event of recentFailures(".local")) {
        void handleStatus(".local", event).catch(() => console.error("Recovery pending. Check meeting:status."));
      }
    }
    console.log("Recall region", region);
    console.log(`Health check available at http://127.0.0.1:${port}/health`);
    console.log("Dashboard events: POST /webhooks/recall");
    console.log("Live transcript: POST /webhooks/transcript");
    console.log(showLive ? "Speaker names and speech will appear in this terminal."
      : "Speech hidden. Enable RECALL_LIVE_TRANSCRIPTION in an interactive terminal to see words.");
  });
}