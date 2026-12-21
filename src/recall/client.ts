/**
 * All requests stay on the configured regional host. A timed-out POST may
 * already have created a bot, so the client never retries automatically.
 */
import { getRecallConfig } from "../config.ts";

const hints: Record<number, string> = {
  400: "Check the request parameters.",
  401: "Check RECALL_API_KEY and RECALL_REGION.",
  403: "Check workspace permissions.",
  404: "Check the resource ID and workspace region.",
  429: "The workspace is rate limited. Wait before trying again.",
};

export class RecallHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    const hint = hints[status] ?? (status >= 500 ? "Recall reported a server error." : "Request rejected.");
    super(`Recall HTTP ${status}. ${hint}`);
    this.name = "RecallHttpError";
    this.status = status;
  }
}

export async function requestRecall(
  method: "GET" | "POST",
  path: string,
  body?: object,
): Promise<Response> {
  const { region, apiKey } = getRecallConfig();
  const signal = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetch(`https://${region}.recall.ai/api/v1/${path}`, {
      method,
      headers: {
        Authorization: `Token ${apiKey}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal,
    });
  } catch {
    throw new Error(signal.aborted
      ? "Recall request timed out after 10 seconds."
      : "Recall request failed. Check connectivity and the region. Redirects are blocked.");
  }

  if (!response.ok) {
    // Provider error bodies can echo meeting links or other private input.
    await response.body?.cancel().catch(() => {});
    throw new RecallHttpError(response.status);
  }
  return response;
}