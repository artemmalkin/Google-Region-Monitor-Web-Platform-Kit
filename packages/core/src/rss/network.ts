import { lookup } from "node:dns/promises";
import { Agent, fetch } from "undici";
import { isPublicIp, publicLink } from "../collection/links";

const maxBytes = 4 * 1024 * 1024;
const agent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      void lookup(hostname, { all: true }).then(
        (addresses) => {
          if (
            !addresses.length ||
            addresses.some(({ address }) => !isPublicIp(address))
          ) {
            callback(new Error("RSS_PRIVATE_ADDRESS"), "", 0);
            return;
          }
          if (options.all) {
            callback(null, addresses);
            return;
          }
          const chosen = addresses.find(
            ({ family }) => !options.family || family === options.family,
          );
          if (chosen) callback(null, chosen.address, chosen.family);
          else callback(new Error("RSS_ADDRESS_UNAVAILABLE"), "", 0);
        },
        (error) => callback(error, "", 0),
      );
    },
    timeout: 5000,
  },
});

export type FeedResponse = {
  url: string;
  status: number;
  body: string;
  links: string;
  etag: string | null;
  lastModified: string | null;
  retryAt: Date | null;
};
export type FeedRequest = (
  url: string,
  signal: AbortSignal,
  validators?: { etag?: string | null; lastModified?: string | null },
) => Promise<FeedResponse>;

function retryAfter(value: string | null) {
  if (!value) return null;
  const time = /^\d+$/.test(value)
    ? Date.now() + Number(value) * 1000
    : Date.parse(value);
  return Number.isFinite(time) && time > Date.now()
    ? new Date(Math.min(time, Date.now() + 7 * 86_400_000))
    : null;
}

export const fetchFeed: FeedRequest = async (address, signal, validators) => {
  let target = publicLink(address);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  for (let hop = 0; target && hop <= 5; hop++) {
    const response = await fetch(target, {
      dispatcher: agent,
      redirect: "manual",
      credentials: "omit",
      signal: deadline,
      headers: {
        accept:
          "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, text/html;q=0.8, */*;q=0.2",
        "user-agent": "GoogleRegionMonitor-RSS/1.0",
        ...(hop === 0 &&
          validators?.etag && { "if-none-match": validators.etag }),
        ...(hop === 0 &&
          validators?.lastModified && {
            "if-modified-since": validators.lastModified,
          }),
      },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) break;
      target = publicLink(new URL(location, target).href);
      continue;
    }
    const metadata = {
      url: target.href,
      status: response.status,
      links: response.headers.get("link")?.slice(0, 20_000) ?? "",
      etag: response.headers.get("etag")?.slice(0, 512) ?? null,
      lastModified:
        response.headers.get("last-modified")?.slice(0, 128) ?? null,
      retryAt: retryAfter(response.headers.get("retry-after")),
    };
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { ...metadata, body: "" };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) throw new Error("RSS_TOO_LARGE");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const raw = Buffer.concat(chunks);
    const charset =
      response.headers
        .get("content-type")
        ?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
      raw
        .subarray(0, 256)
        .toString("latin1")
        .match(/<\?xml[^>]*encoding=["']([\w-]+)/i)?.[1] ??
      (raw[0] === 255 && raw[1] === 254
        ? "utf-16le"
        : raw[0] === 254 && raw[1] === 255
          ? "utf-16be"
          : "utf-8");
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(charset);
    } catch {
      decoder = new TextDecoder();
    }
    return { ...metadata, body: decoder.decode(raw) };
  }
  throw new Error("RSS_REDIRECT");
};
