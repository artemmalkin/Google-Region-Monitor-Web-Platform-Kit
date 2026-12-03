import { object } from "./results";
import { providerRequest, type Operation } from "./plan";

const endpoint = "https://scraper.2captcha.com";
const maxPayload = 16 * 1024 * 1024;

type Start =
  | { kind: "accepted"; reference: string; result?: unknown }
  | { kind: "overloaded"; delayMs: number }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };
type Poll =
  | { kind: "result"; result: unknown }
  | { kind: "pending"; delayMs: number }
  | { kind: "failed"; code: string };

export type CollectionProvider = {
  submit(operation: Operation): Promise<Start>;
  poll(reference: string): Promise<Poll>;
};

function retryDelay(response: Response, fallback: number) {
  const header = response.headers.get("retry-after");
  if (!header) return fallback;
  const delta = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - Date.now();
  return Number.isFinite(delta)
    ? Math.min(300_000, Math.max(fallback, delta))
    : fallback;
}

function reference(value: unknown, secret: string) {
  return typeof value === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
    (!secret || !value.includes(secret))
    ? value
    : null;
}

function debugReference(response: Response) {
  try {
    return object(JSON.parse(response.headers.get("x-debug") || "{}"))
      .response_id;
  } catch {
    return undefined;
  }
}

async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  if (Number(response.headers.get("content-length")) > maxPayload) {
    await reader.cancel();
    return null;
  }

  const decoder = new TextDecoder();
  let length = 0;
  let data = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maxPayload) {
        await reader.cancel();
        return null;
      }
      data += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(data + decoder.decode()) as unknown;
  } catch {
    return null;
  }
}

export async function twoCaptchaBalance(
  apiKey: string,
  send: typeof fetch = fetch,
) {
  const response = await send("https://api.2captcha.com/getBalance", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ clientKey: apiKey }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const result = object(await json(response));
  if (
    !response.ok ||
    result.errorId !== 0 ||
    typeof result.balance !== "number" ||
    !Number.isFinite(result.balance)
  )
    throw new Error("PROVIDER_BALANCE_UNAVAILABLE");
  return result.balance;
}

export type HistoryType = "google_search" | "scrape";

export async function twoCaptchaHistory(
  apiKey: string,
  type: HistoryType,
  offset: number,
  limit: number,
  send: typeof fetch = fetch,
): Promise<unknown[]> {
  const params = new URLSearchParams({
    task_type: type,
    offset: String(offset),
    limit: String(limit),
  });
  const response = await send(endpoint + "/task_history?" + params, {
    headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  const data = await json(response);
  if (!response.ok || !Array.isArray(data))
    throw new Error("PROVIDER_HISTORY_UNAVAILABLE");
  return data;
}

export function twoCaptchaProvider(
  apiKey: string,
  send: typeof fetch = fetch,
): CollectionProvider {
  return {
    async submit(operation) {
      const params = providerRequest(operation);
      let response: Response;
      try {
        response = await send(endpoint + "/tasks/request", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(params),
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        return { kind: "unknown" };
      }

      const headerRef = reference(debugReference(response), apiKey);
      const payload = await json(response);
      const body = object(payload);
      const bodyRef = reference(body.response_id, apiKey);
      if (headerRef && bodyRef && headerRef !== bodyRef)
        return { kind: "unknown" };
      const ref = headerRef ?? bodyRef;
      if (ref) {
        const immediate =
          response.status === 200 &&
          ["success", "warn", "no_results"].includes(String(body.status));
        return {
          kind: "accepted",
          reference: ref,
          ...(immediate && { result: payload }),
        };
      }
      if (
        response.status === 503 &&
        body.status === "error" &&
        body.error === "Service overloaded"
      ) {
        return { kind: "overloaded", delayMs: retryDelay(response, 5000) };
      }
      if (
        [400, 401, 402, 403, 422].includes(response.status) &&
        body.status === "error"
      ) {
        return {
          kind: "rejected",
          code: [401, 402, 403].includes(response.status)
            ? "PROVIDER_AUTH_OR_BALANCE"
            : "PROVIDER_REJECTED",
        };
      }
      return { kind: "unknown" };
    },

    async poll(id) {
      if (!reference(id, apiKey))
        return { kind: "failed", code: "INVALID_PROVIDER_REFERENCE" };
      let response: Response;
      try {
        // The result endpoint uses the reference; the authorization key stays on POST.
        response = await send(
          endpoint + "/tasks/result/" + encodeURIComponent(id),
          {
            headers: { Accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
          },
        );
      } catch {
        return { kind: "pending", delayMs: 5000 };
      }
      const payload = await json(response);
      if (
        response.status === 200 &&
        payload &&
        object(payload).status &&
        object(payload).status !== "pending"
      )
        return { kind: "result", result: payload };
      if (response.status === 410)
        return { kind: "failed", code: "RESULT_EXPIRED" };
      if (response.status === 422)
        return { kind: "failed", code: "PROVIDER_RESULT_ERROR" };
      return {
        kind: "pending",
        delayMs: retryDelay(response, response.status === 202 ? 3500 : 5000),
      };
    },
  };
}
