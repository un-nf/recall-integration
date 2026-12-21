import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/server.ts";

// The health endpoint must work before a workspace is configured. Probe a private path as well because the tunnel exposes every route on this port to the internet.
test("health works without credentials and private files stay inaccessible", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    const health = await fetch(origin + "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal((await fetch(origin + "/.env")).status, 404);
  } finally {
    server.close();
  }
});