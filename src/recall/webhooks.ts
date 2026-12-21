/** Verify the exact bytes Recall signed before interpreting any JSON. */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export type Channel = "dashboard" | "live";
export class WebhookError extends Error {
  status: number;
  constructor(status: number) {
    super(`Webhook rejected (HTTP ${status})`);
    this.status = status;
  }
}

export function signingKey(secret?: string): Buffer {
  if (!secret || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw new WebhookError(503);
  const encoded = secret.slice(6);
  const key = Buffer.from(encoded, "base64");
  if (!key.length || key.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
    throw new WebhookError(503);
  }
  return key;
}

export function verifyWebhook(channel: Channel, headers: IncomingHttpHeaders, raw: Buffer) {
  // Legacy dashboard subscriptions use an endpoint-specific Svix secret.
  // The real-time endpoint always uses the workspace secret.
  const legacy = channel === "dashboard" && !!process.env.RECALL_SVIX_WEBHOOK_SECRET;
  const prefix = legacy ? "svix" : "webhook";
  const key = signingKey(legacy ? process.env.RECALL_SVIX_WEBHOOK_SECRET
    : process.env.RECALL_WORKSPACE_VERIFICATION_SECRET);
  const id = headers[`${prefix}-id`];
  const timestamp = headers[`${prefix}-timestamp`];
  const signatures = headers[`${prefix}-signature`];
  if (typeof id !== "string" || !id || typeof timestamp !== "string" || !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || typeof signatures !== "string") {
    throw new WebhookError(401);
  }
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(raw).digest();
  const valid = signatures.split(/\s+/).some(entry => {
    if (!/^v1,[A-Za-z0-9+/]+={0,2}$/.test(entry)) return false;
    const candidate = Buffer.from(entry.slice(3), "base64");
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  });
  if (!valid) throw new WebhookError(401);
  return id;
}