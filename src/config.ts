import type { CreateBotRequest } from "./recall/types.ts";
import { signingKey } from "./recall/webhooks.ts";

// Validate only when a Recall operation runs. The local health check needs no credentials.
const regions = new Set(["us-west-2", "us-east-1", "eu-central-1", "ap-northeast-1"]);

export function getRecallConfig(env = process.env) {
  const region = env.RECALL_REGION?.trim();
  const apiKey = env.RECALL_API_KEY?.trim();
  if (!region || !regions.has(region)) {
    throw new Error("Set RECALL_REGION to the region of your Recall workspace.");
  }
  if (!apiKey || !/^[!-~]+$/.test(apiKey)) {
    throw new Error("Set RECALL_API_KEY to the raw workspace key without the Token prefix.");
  }
  return { region, apiKey };
}

// Dashboard subscriptions are configured in Recall. Only live speech goes
// in a Create Bot request, and only after the operator enables it.
export function liveRecordingConfig(): CreateBotRequest["recording_config"] {
  if (process.env.RECALL_LIVE_TRANSCRIPTION !== "true") return;
  const origin = URL.parse(process.env.PUBLIC_API_BASE_URL ?? "");
  if (!origin || origin.protocol !== "https:" || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Live transcription needs a stable HTTPS origin in PUBLIC_API_BASE_URL.");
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
      type: "webhook", url: origin.origin + "/webhooks/transcript", events: ["transcript.data"],
    }],
  };
}