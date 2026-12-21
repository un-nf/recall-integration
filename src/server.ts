/** One server, two subscriptions. Dashboard events report lifecycle changes.
 * Per-bot real-time endpoints deliver speech. Neither endpoint serves private data.
 */
import { createServer, type IncomingMessage } from "node:http";
import { parseEvent, recordDelivery, type StatusEvent } from "./meetings/events.ts";
import { recoverBot, stopRecovery } from "./meetings/recovery.ts";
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

export function createApp(directory = ".local") {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    const channel = request.url === "/webhooks/recall" ? "dashboard"
      : request.url === "/webhooks/transcript" ? "live" : undefined;
    if (!channel || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }

    try {
      const raw = await readBody(request);
      const id = verifyWebhook(channel, request.headers, raw);
      let value: unknown;
      try {
        value = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new WebhookError(400);
      }
      const event = parseEvent(channel, value);
      if (event?.event === "bot.call_ended" || event?.event === "bot.recording_permission_denied") {
        await stopRecovery(directory, event.botId);
      }
      if (!event || !await recordDelivery(directory, id, event)) {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(202).end();
      console.log(event.channel, event.event, event.botId);
      if (event.channel === "dashboard" && event.event === "bot.fatal") {
        // Never delay the acknowledgement for a timer or outbound API request.
        void handleStatus(directory, event).catch(() => {
          console.error("Recovery could not be confirmed. Check Recall Explorer for bot", event.botId);
        });
      }
    } catch (error) {
      const status = error instanceof WebhookError ? error.status : 500;
      if (status >= 500) console.error("Webhook unavailable. Check signing configuration and local storage.");
      response.writeHead(status).end();
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, "127.0.0.1", () => {
    console.log(`Health check available at http://127.0.0.1:${port}/health`);
    console.log("Dashboard events: POST /webhooks/recall");
    console.log("Live transcript: POST /webhooks/transcript");
  });
}