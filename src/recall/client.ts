/** Reads can retry here. Mutations opt in at the caller with one key for the whole operation. */
import { setTimeout as wait } from "node:timers/promises";
import { getRecallConfig } from "../config.ts";

const hints: Record<number, string> = {
  400: "Check the request parameters.",
  401: "Check RECALL_API_KEY and RECALL_REGION.",
  403: "Check workspace permissions.",
  404: "Check the resource ID and workspace region.",
  409: "Check for an existing or in-progress operation.",
  429: "The workspace is rate limited.",
  507: "Recall has no ad hoc bots available.",
};

export class RecallHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  priorAttempt = false;

  constructor(status: number, retryAfterMs?: number) {
    const hint = hints[status] ?? (status >= 500 ? "Recall reported a server error." : "Request rejected.");
    const wait = retryAfterMs ? ` Retry after ${Math.ceil(retryAfterMs / 1000)} seconds.` : "";
    super(`Recall HTTP ${status}. ${hint}${wait}`);
    this.name = "RecallHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class RecallNetworkError extends Error {}

export async function requestRecall(
  method: "GET" | "POST",
  path: string,
  body?: object,
  idempotencyKey?: string,
): Promise<Response> {
  const config = getRecallConfig();
  const send = () => sendOnce(config, method, path, body, idempotencyKey);
  return method === "GET" ? retryIdempotent(send) : send();
}

async function sendOnce({ region, apiKey }: ReturnType<typeof getRecallConfig>, method: "GET" | "POST",
    path: string, body?: object, idempotencyKey?: string): Promise<Response> {
  const signal = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetch(`https://${region}.recall.ai/api/v1/${path}`, {
      method,
      headers: {
        Authorization: `Token ${apiKey}`,
        ...(body && { "Content-Type": "application/json" }),
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal,
    });
  } catch {
    throw new RecallNetworkError(signal.aborted
      ? "Recall request timed out after 10 seconds."
      : "Recall request failed. Check connectivity and the region. Redirects are blocked.");
  }

  if (response.ok) return response;

  // Other conflicts can be cached. Only retry Recall's specific in-progress response.
  let retryAfterMs: number | undefined;
  if (response.status === 409 && idempotencyKey) {
    const message = await response.text().catch(() => "");
    if (message.startsWith("Another request with this Idempotency-Key is being processed")) {
      retryAfterMs = 0;
    }
  } else {
    await response.body?.cancel().catch(() => {});
    const hint = response.headers.get("Retry-After")?.trim();
    if (hint && [429, 502, 503, 504, 507].includes(response.status)) {
      const delay = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
      if (Number.isSafeInteger(delay) && Date.now() + delay <= 8.64e15) retryAfterMs = Math.max(0, delay);
    }
  }
  // Fall back to Recall's retry guidance when the gateway omits Retry-After. Long waits are saved against the original create request.
  if (response.status === 507) retryAfterMs ??= 30_000;
  if (response.status === 503) retryAfterMs ??= 10_000;
  // Do not include provider error bodies, which can echo private meeting links.
  throw new RecallHttpError(response.status, retryAfterMs);
}

/** The operation must reuse its original key and payload, even if the response was lost. */
export async function retryIdempotent<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt && error instanceof RecallHttpError) error.priorAttempt = true;
      if (attempt >= 2) throw error;
      let delay = 250 * 2 ** attempt;
      if (error instanceof RecallHttpError) {
        if (error.retryAfterMs !== undefined) delay = Math.max(delay, error.retryAfterMs);
        else if (![502, 503, 504].includes(error.status)) throw error;
      } else if (!(error instanceof RecallNetworkError)) {
        throw error;
      }
      // Leave long rate-limit waits to the caller rather than retrying too soon.
      if (delay > 5_000) throw error;
      await wait(delay + Math.floor(Math.random() * 100));
    }
  }
}