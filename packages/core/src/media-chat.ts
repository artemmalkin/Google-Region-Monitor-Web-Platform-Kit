import { fetch, ProxyAgent, type Response } from "undici";
import { z } from "zod";
import { infinityEndpoint, mediaResult } from "./media-regionality";

export class MediaChatError extends Error {
  constructor(
    readonly code: string,
    readonly waitMs = 30_000,
    readonly failedProxy = false,
  ) {
    super(code);
  }
}

type ChatItem = { id: string; domain: string };
type Proxy = { host: string; port: number; username: string; password: string };
type Provider = {
  kind: string;
  endpoint: string;
  model: string;
  session: string;
  apiKey?: string;
  proxy?: Proxy;
};

const responseSchema = z.strictObject({
  requestId: z.string(),
  items: z.array(mediaResult.extend({ id: z.string() })).max(20),
});

export function mediaPrompt(requestId: string, items: ChatItem[]) {
  return [
    "Определи страну редакции СМИ по домену. Страна публикации, язык статьи и место события не определяют страну редакции.",
    "Если домен принадлежит соцсети, отметь social и укажи country: null. Для соцсетей страну не определяй.",
    "Виды: media (СМИ), social (соцсеть), other (другой сайт), unknown (неизвестно).",
    "Страна — двухбуквенный код ISO 3166-1 alpha-2 или null при недостатке сведений. Не угадывай.",
    'Верни только JSON без Markdown: {"requestId":"<тот же ID>","items":[{"id":"<тот же ID>","kind":"media","country":"BO"}]}. Дай ровно один результат на каждый ID.',
    JSON.stringify({ requestId, items }),
  ].join("\n");
}

export function parseMediaReply(
  text: string,
  requestId: string,
  items: ChatItem[],
) {
  try {
    const value = responseSchema.parse(JSON.parse(text));
    const byId = new Map(value.items.map((item) => [item.id, item]));
    if (
      value.requestId !== requestId ||
      byId.size !== items.length ||
      value.items.length !== items.length ||
      items.some((item) => !byId.has(item.id))
    )
      throw new MediaChatError("INVALID_REPLY");
    return items.map(({ id }) => {
      const { country, kind } = byId.get(id)!;
      return { country, kind };
    });
  } catch {
    throw new MediaChatError("INVALID_REPLY");
  }
}

const object = (value: unknown) =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
function answer(value: unknown) {
  const data = object(value);
  const choice = Array.isArray(data.choices) ? object(data.choices[0]) : {};
  const message = object(choice.message ?? data.message);
  const inner = object(data.response);
  const output = inner.output ?? data.output;
  const parts = Array.isArray(output)
    ? output.flatMap((item) => {
        const content = object(item).content;
        return Array.isArray(content)
          ? content.flatMap((part) => {
              const { type, text } = object(part);
              return (type === "output_text" || type === "text") &&
                typeof text === "string"
                ? [text]
                : [];
            })
          : [];
      })
    : [];
  return [
    typeof value === "string" ? value : undefined,
    data.final_reply,
    message.content,
    message.text,
    data.output_text,
    data.text,
    inner.output_text,
    inner.text,
    data.content,
    parts.length ? parts.join("\n") : undefined,
  ].find((candidate): candidate is string => typeof candidate === "string");
}

async function readReply(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new MediaChatError("INVALID_REPLY");
  const streamed = response.headers
    .get("content-type")
    ?.includes("text/event-stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let result = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        buffer += decoder.decode();
        if (!streamed) {
          const value: unknown = JSON.parse(buffer);
          if (object(value).error) throw protocolError(object(value), response);
          return answer(value) ?? JSON.stringify(value);
        }
        buffer += "\n";
      } else {
        bytes += chunk.value.length;
        if (bytes > 256_000) throw new MediaChatError("INVALID_REPLY");
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      while (streamed && buffer.includes("\n")) {
        const newline = buffer.indexOf("\n");
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") return result;
        const data = object(JSON.parse(payload));
        const type = String(data.type ?? "");
        if (type === "error" || data.error) throw protocolError(data, response);
        const direct = answer(data);
        if (
          type === "assistant_final" ||
          typeof data.final_reply === "string" ||
          [
            "response.output_text.done",
            "response.completed",
            "response.done",
            "stream_end",
            "done",
            "assistant.completed",
            "message.completed",
          ].includes(type) ||
          data.done === true ||
          data.finished === true ||
          data.final === true
        )
          return direct || result;
        const choice = Array.isArray(data.choices)
          ? object(data.choices[0])
          : {};
        const delta =
          object(choice.delta).content ??
          data.delta ??
          data.content ??
          data.text;
        if (typeof delta === "string") result += delta;
        if (choice.finish_reason) return direct || result;
      }
      if (chunk.done) return result;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function retryDelay(retryAfter: string | null) {
  const ms = !retryAfter
    ? 60_000
    : /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(ms)
    ? Math.min(2_147_483_647 * 1000, Math.max(1000, ms))
    : 60_000;
}

function protocolError(data: Record<string, unknown>, response: Response) {
  const error = object(data.error);
  const code =
    error.status ?? error.code ?? data.status_code ?? data.code ?? data.status;
  if (
    code === 429 ||
    code === "429" ||
    code === "rate_limit" ||
    code === "rate_limit_exceeded"
  )
    return new MediaChatError(
      "HTTP_429",
      retryDelay(response.headers.get("retry-after")),
    );
  return new MediaChatError("PROVIDER_ERROR");
}

export async function classifyMedia(
  provider: Provider,
  requestId: string,
  items: ChatItem[],
) {
  const infinity = provider.kind === "chatinfinity";
  if (infinity && !provider.proxy) throw new MediaChatError("PROXY_REQUIRED");
  if (!infinity && !provider.apiKey)
    throw new MediaChatError("API_KEY_REQUIRED");
  const proxy = provider.proxy;
  const dispatcher =
    proxy &&
    new ProxyAgent({
      uri: "http://" + proxy.host + ":" + proxy.port,
      token:
        "Basic " +
        Buffer.from(proxy.username + ":" + proxy.password).toString("base64"),
      connect: { timeout: 8000 },
    });
  const prompt = mediaPrompt(requestId, items);
  const messages = [{ role: "user", content: prompt }];
  const payload = infinity
    ? {
        model: provider.model,
        message: prompt,
        conversation_id: provider.session,
        conversation: [{ ...messages[0], timestamp: Date.now() }],
      }
    : { model: provider.model, messages, stream: false };
  try {
    const response = await fetch(
      infinity ? infinityEndpoint : provider.endpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(provider.apiKey && {
            authorization: "Bearer " + provider.apiKey,
          }),
        },
        credentials: "omit",
        body: JSON.stringify(payload),
        redirect: "error",
        ...(dispatcher && { dispatcher }),
        signal: AbortSignal.timeout(45_000),
      },
    ).catch(() => {
      throw new MediaChatError(
        proxy ? "TRANSPORT_PROXY" : "TRANSPORT",
        5000,
        Boolean(proxy),
      );
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 429)
        throw new MediaChatError(
          "HTTP_429",
          retryDelay(response.headers.get("retry-after")),
        );
      if (response.status === 407)
        throw new MediaChatError("HTTP_407", 5000, true);
      throw new MediaChatError(
        "HTTP_" + response.status,
        [401, 403].includes(response.status) ? 3600_000 : 30_000,
      );
    }
    const text = await readReply(response).catch((error) => {
      if (error instanceof MediaChatError) throw error;
      throw new MediaChatError(
        error instanceof SyntaxError ? "INVALID_REPLY" : "INCOMPLETE_REPLY",
      );
    });
    return parseMediaReply(text, requestId, items);
  } finally {
    if (dispatcher) await dispatcher.destroy().catch(() => undefined);
  }
}
