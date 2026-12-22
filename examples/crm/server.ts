/** Single-operator development host. Keep this listener off the webhook tunnel. A production host must replace loopback access with user authentication, per-record authorization, CSRF protection and its own retention policy. */
import { createServer, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readFile } from "node:fs/promises";
import { getRecallConfig, liveRecordingConfig } from "../../src/config.ts";
import { CapacityError } from "../../src/meetings/limits.ts";
import { RecallHttpError } from "../../src/recall/client.ts";
import { CrmHost, InputError } from "./host.ts";

const assets = new Map([
  ["/", ["index.html","text/html"]], ["/app.js", ["app.js","text/javascript"]],
  ["/style.css", ["style.css","text/css"]], ["/review.js", ["review.js","text/javascript"]],
]);

async function input(request: IncomingMessage) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 16_384) throw new InputError("Request too large.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString());
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError("Expected JSON object.");
  return value;
}

export function createCrm(host: CrmHost) {
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const origin = "127.0.0.1:" + request.socket.localPort;
    if (request.headers.host !== origin || request.headers["x-forwarded-for"] || request.headers["x-forwarded-host"]) {
      response.writeHead(403).end();
      return;
    }

    const path = request.url ?? "";
    try {
      if (path === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }
      // Send only a refresh signal. The view endpoint resolves the current deal and participant before returning any transcript or private suggestion.
      if (path === "/updates" && request.method === "GET" && host.live) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(": connected\n\n");
        const notify = (dealId: string) => { response.write("data: " + JSON.stringify({ dealId }) + "\n\n"); };
        host.updates.add(notify);
        response.on("close", () => host.updates.delete(notify));
        return;
      }
      // Browsers request byte ranges when seeking. Forward only one validated range and a small response header allowlist. Never redirect to storage.
      const video = /^\/video\/([\w-]+)\/([\w-]+)\/([\w-]+)\/(play|download)$/.exec(path);
      if (video && request.method === "GET") {
        if (request.headers["sec-fetch-site"] !== "same-origin") {
          response.writeHead(403).end();
          return;
        }
        const controller = new AbortController();
        response.once("close", () => controller.abort());
        const media = await host.video(video[1], video[2], video[3],
          AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]), request.headers.range);
        response.setHeader("Content-Type", "video/mp4");
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        const disposition = video[4] === "download" ? "attachment" : "inline";
        response.setHeader("Content-Disposition", disposition + "; filename=meeting-" + video[3] + ".mp4");
        for (const key of ["content-length", "content-range"]) {
          const value = media.headers.get(key);
          if (value) response.setHeader(key, value);
        }
        response.writeHead(media.status);
        await pipeline(Readable.fromWeb(media.body!), response);
        return;
      }
      const file = assets.get(path);
      if (file && request.method === "GET") {
        const bytes = await readFile(new URL("../../web/" + file[0], import.meta.url));
        response.writeHead(200, { "Content-Type": file[1] + "; charset=utf-8" }).end(bytes);
        return;
      }
      if (request.method !== "POST" || !path.startsWith("/api/")) {
        response.writeHead(404).end();
        return;
      }
      if (request.headers.origin !== "http://" + origin || request.headers["content-type"] !== "application/json") {
        response.writeHead(403).end();
        return;
      }
      const result = await host.handle(path.slice(5), await input(request));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      if (response.destroyed || response.headersSent) { response.destroy(); return; }
      const safe = error instanceof InputError || error instanceof CapacityError || error instanceof RecallHttpError;
      const status = error instanceof CapacityError ? 429 : error instanceof SyntaxError || error instanceof InputError ? 400 : 502;
      const message = safe ? error.message : path.startsWith("/video/") || ["/api/report","/api/summarize"].includes(path)
        ? "Unable to load meeting data. Check availability and refresh the report."
        : "Unable to confirm this request. Check meeting:status before retrying.";
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: message }));
    }
  });
  return server;
}

if (import.meta.main) {
  const live = process.argv.includes("--live");
  const port = Number(process.env.CRM_PORT ?? 3100);
  const webhookPort = Number(process.env.PORT ?? 3000);
  if (![port, webhookPort].every(n => Number.isInteger(n) && n > 0 && n <= 65535) || port === webhookPort) {
    throw new Error("Use distinct valid CRM_PORT and PORT values. Only tunnel PORT.");
  }
  if (live) {
    console.log("Recall region", getRecallConfig().region);
    process.env.RECALL_LIVE_TRANSCRIPTION = "true";
    liveRecordingConfig();
  }
  // Supply an approved Summarizer as the third argument to enable the optional button.
  const host = new CrmHost(".local", live);
  const crm = createCrm(host);
  const webhooks = live ? host.meetings.webhookServer() : undefined;
  function stop() {
    console.error("Cannot bind to the requested ports. Stop any other dev or CRM server using them.");
    webhooks?.close();
    crm.close();
    process.exitCode = 1;
  }
  function listen() {
    crm.once("error", stop).listen(port, "127.0.0.1", () => {
      console.log(`Local CRM at http://127.0.0.1:${port}`);
      console.log(live ? `Only tunnel webhook port ${webhookPort}. Live dispatch requires confirmation in the CRM.`
        : "Offline demo. No bot or external API requests.");
    });
  }
  if (webhooks) webhooks.once("error", stop).listen(webhookPort, "127.0.0.1", listen);
  else listen();
}