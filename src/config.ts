import { isIP } from "node:net";
import type { CreateBotRequest } from "./recall/types.ts";
import { signingKey } from "./recall/webhooks.ts";

// Validate only when a Recall operation runs. The local health check needs no credentials.
const regions = new Set(["us-west-2", "us-east-1", "eu-central-1", "ap-northeast-1"]);

export function recallRegion(env = process.env) {
  const region = env.RECALL_REGION?.trim();
  if (!region || !regions.has(region)) {
    throw new Error("Set RECALL_REGION to the region of your Recall workspace.");
  }
  return region;
}

export function getRecallConfig(env = process.env) {
  const region = recallRegion(env);
  const apiKey = env.RECALL_API_KEY?.trim();
  if (!apiKey || !/^[!-~]+$/.test(apiKey)) {
    throw new Error("Set RECALL_API_KEY to the raw workspace key without the Token prefix.");
  }
  return { region, apiKey };
}

// Recall accepts public DNS names for callbacks and meeting links. URL normalizes alternate IPv4 formats and brackets IPv6 literals.
export function publicHttpsUrl(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, "");
  if (!host.includes(".") || host.endsWith(".localhost") || isIP(host) || host.startsWith("[")) return null;
  return url;
}

// Dashboard subscriptions are configured separately. Only live speech belongs in the Create Bot request.
export function liveRecordingConfig(): CreateBotRequest["recording_config"] {
  if (process.env.RECALL_LIVE_TRANSCRIPTION !== "true") return;
  const origin = publicHttpsUrl(process.env.PUBLIC_API_BASE_URL ?? "");
  if (!origin || origin.href !== origin.origin + "/") {
    throw new Error("Live transcription needs a stable public HTTPS origin in PUBLIC_API_BASE_URL.");
  }
  try {
    signingKey(process.env.RECALL_WORKSPACE_VERIFICATION_SECRET);
  } catch {
    throw new Error("Set RECALL_WORKSPACE_VERIFICATION_SECRET before enabling live transcription.");
  }
  return {
    transcript: {
      provider: { recallai_streaming: { mode: "prioritize_low_latency", language_code: "en" } },
      diarization: { use_separate_streams_when_available: true },
    },
    realtime_endpoints: [{
      // PUBLIC_API_BASE_URL supplies only the HTTPS origin. If you change this path, update the matching POST route in src/server.ts too.
      type: "webhook", url: origin.origin + "/webhooks/transcript", events: ["transcript.data"],
    }],
  };
}