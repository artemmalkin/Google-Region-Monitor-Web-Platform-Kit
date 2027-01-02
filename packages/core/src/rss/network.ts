import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Transform, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createUnzip } from "node:zlib";
import { Agent, request, type Dispatcher } from "undici";
import { isGoogleNewsUrl } from "../../../../browser-extension/rss-url.mjs";
import { isPublicIp, publicLink } from "../collection/links";
import type { TrackTraffic, Traffic, TrafficRoute } from "./traffic";

const maxBytes = 4 * 1024 * 1024;

export async function publicAddresses(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await lookup(host, { all: true });
  if (
    !addresses.length ||
    addresses.some(({ address }) => !isPublicIp(address))
  )
    throw new Error("RSS_PRIVATE_ADDRESS");
  return addresses;
}

export const publicLookup: LookupFunction = (hostname, options, callback) => {
  void publicAddresses(hostname).then(
    (addresses) => {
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
};

const agent = new Agent({ connect: { lookup: publicLookup, timeout: 5000 } });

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

export class RssProxyFailure extends Error {
  constructor(
    readonly code:
      | "RSS_PROXY_CONNECT"
      | "RSS_PROXY_AUTH"
      | "RSS_PROXY_UNAVAILABLE"
      | "RSS_GOOGLE_NEWS_PROXY_ONLY",
  ) {
    super(code);
  }
}

function retryAfter(value: string) {
  if (!value) return null;
  const time = /^\d+$/.test(value)
    ? Date.now() + Number(value) * 1000
    : Date.parse(value);
  return Number.isFinite(time) && time > Date.now()
    ? new Date(Math.min(time, Date.now() + 7 * 86_400_000))
    : null;
}

function headerSize(headers: Record<string, string | string[] | undefined>) {
  return Object.entries(headers).reduce(
    (sum, [name, values]) =>
      sum +
      (Array.isArray(values) ? values : values ? [values] : []).reduce(
        (n, value) =>
          n + Buffer.byteLength(name) + Buffer.byteLength(value) + 4,
        0,
      ),
    2,
  );
}

// Count compressed body bytes before decoding, including partially received bodies.
async function readBody(
  body: Dispatcher.ResponseData["body"],
  encoding: string,
  count: Traffic,
  signal: AbortSignal,
) {
  const chunks: Buffer[] = [];
  let decoded = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      count.responseBody += chunk.length;
      done(
        count.responseBody > maxBytes ? new Error("RSS_TOO_LARGE") : null,
        chunk,
      );
    },
  });
  const decoders = encoding
    .toLowerCase()
    .split(",")
    .reverse()
    .map((coding) => {
      switch (coding.trim()) {
        case "":
        case "identity":
          return null;
        case "gzip":
        case "x-gzip":
          return createGunzip();
        case "deflate":
          return createUnzip();
        case "br":
          return createBrotliDecompress();
        default:
          throw new Error("RSS_UNSUPPORTED_ENCODING");
      }
    })
    .filter((item) => item !== null);
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      decoded += chunk.length;
      if (decoded > maxBytes) done(new Error("RSS_TOO_LARGE"));
      else {
        chunks.push(chunk);
        done();
      }
    },
  });
  await pipeline([body, meter, ...decoders, sink], { signal });
  return Buffer.concat(chunks, decoded);
}

export function feedTransport(
  options: {
    dispatcher?: Dispatcher;
    route?: TrafficRoute;
    timeoutMs?: number;
    track?: TrackTraffic;
  } = {},
): FeedRequest {
  return async (address, signal, validators) => {
    let target = publicLink(address);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(options.timeoutMs ?? 6000),
    ]);
    for (let hop = 0; target && hop <= 5; hop++) {
      if (options.route !== "proxy" && isGoogleNewsUrl(target))
        throw new RssProxyFailure("RSS_GOOGLE_NEWS_PROXY_ONLY");
      const headers = {
        host: target.host,
        accept:
          "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, text/html;q=0.8, */*;q=0.2",
        "accept-encoding": "gzip, deflate, br",
        "user-agent": "GoogleRegionMonitor-RSS/1.0",
        ...(hop === 0 &&
          validators?.etag && { "if-none-match": validators.etag }),
        ...(hop === 0 &&
          validators?.lastModified && {
            "if-modified-since": validators.lastModified,
          }),
      };
      const count = {
        requests: 1,
        networkErrors: 0,
        requestBytes: 0,
        responseHeaders: 0,
        responseBody: 0,
      };
      deadline.throwIfAborted();
      const started = new Date();
      try {
        const response = await request(target, {
          dispatcher: options.dispatcher ?? agent,
          headers,
          signal: deadline,
          idempotent: false,
        });
        // Discarding an unread Undici body can emit an AbortError after destroy().
        // Observe stream completion before any branch can cancel it.
        const bodyClosed = finished(response.body, { cleanup: true }).catch(
          () => undefined,
        );
        try {
          count.requestBytes =
            headerSize(headers) +
            Buffer.byteLength(
              "GET " + target.pathname + target.search + " HTTP/1.1\r\n",
            );
          count.responseHeaders = headerSize(response.headers) + 32;
          const get = (name: string) => {
            const value = response.headers[name];
            return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
          };
          if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
            const location = get("location");
            if (!location) break;
            target = publicLink(new URL(location, target).href);
            continue;
          }
          const metadata = {
            url: target.href,
            status: response.statusCode,
            links: get("link").slice(0, 20_000),
            etag: get("etag").slice(0, 512) || null,
            lastModified: get("last-modified").slice(0, 128) || null,
            retryAt: retryAfter(get("retry-after")),
          };
          if (response.statusCode < 200 || response.statusCode >= 300)
            return { ...metadata, body: "" };
          const raw = await readBody(
            response.body,
            get("content-encoding"),
            count,
            deadline,
          );
          const charset =
            get("content-type").match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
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
        } finally {
          response.body.destroy();
          await bodyClosed;
        }
      } catch (error) {
        count.networkErrors = 1;
        deadline.throwIfAborted();
        throw error;
      } finally {
        options.track?.(options.route ?? "direct", started, count);
      }
    }
    throw new Error("RSS_REDIRECT");
  };
}

export const fetchFeed = feedTransport();
