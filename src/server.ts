/**
 * The health endpoint lets a developer check local and tunnel connectivity
 * independently of Recall credentials or a live meeting.
 */
import { createServer } from "node:http";

export function createApp() {
  return createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    response.writeHead(404);
    response.end();
  });
}

if (import.meta.main) {
  const port: number = Number(process.env.PORT ?? 3000);
  createApp().listen(port, "127.0.0.1", () => {
    console.log(`Health check available at http://127.0.0.1:${port}/health`);
  });
}