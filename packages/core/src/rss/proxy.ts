import { Socket } from "node:net";
import { Agent, buildConnector, Client, type Dispatcher } from "undici";
import { z } from "zod";
import { isGoogleNewsUrl } from "../../../../browser-extension/rss-url.mjs";
import type {
  PrismaClient,
  RssProxySettings as Settings,
} from "@prisma/client";
import { publicLink } from "../collection/links";
import { openMediaSecret } from "../media-regionality";
import {
  feedTransport,
  publicAddresses,
  publicLookup,
  RssProxyFailure,
  type FeedRequest,
} from "./network";
import {
  fetchRssInBrowser,
  readRssBrowserSettings,
  type RssBrowserSource,
} from "./browser";
import type { TrackTraffic } from "./traffic";

export const rssProxyId = "rss";
export const defaultRssProxy = {
  mode: "direct",
  protocol: "http",
  host: "",
  username: "",
  firstPort: 10000,
  lastPort: 10999,
  attempts: 2,
  cooldownSeconds: 120,
  timeoutMs: 6000,
  rotation: "domain",
  revision: 0,
};

export const rssProxyInput = z
  .strictObject({
    mode: z.enum(["direct", "direct_then_proxy", "proxy"]),
    protocol: z.enum(["http", "https"]),
    host: z
      .string()
      .trim()
      .toLowerCase()
      .max(253)
      .refine((host) => {
        if (!host) return true;
        const url = publicLink("http://" + host);
        return url?.hostname === host;
      }),
    username: z
      .string()
      .trim()
      .max(250)
      .refine((value) => !value.includes(":")),
    password: z.string().max(512).optional(),
    clearPassword: z.boolean().optional(),
    firstPort: z.int().min(1).max(65535),
    lastPort: z.int().min(1).max(65535),
    attempts: z.int().min(1).max(3),
    cooldownSeconds: z.int().min(15).max(3600),
    timeoutMs: z.int().min(2000).max(12000),
    rotation: z.enum(["domain", "request"]),
  })
  .refine(
    ({ mode, host, username, password, firstPort, lastPort }) =>
      (mode === "direct" || Boolean(host)) &&
      (!password || Boolean(username)) &&
      lastPort >= firstPort &&
      lastPort - firstPort < 1000,
  );

export async function readRssProxy(db: PrismaClient) {
  return db.rssProxySettings.findUnique({ where: { id: rssProxyId } });
}

export function publicRssProxy(settings: Settings | null) {
  if (!settings) return { ...defaultRssProxy, hasPassword: false };
  const { password, ...controls } = settings;
  return { ...controls, hasPassword: password !== null };
}

async function readProxyPassword(settings: Settings, databaseUrl: string) {
  try {
    return settings.password
      ? await openMediaSecret(databaseUrl, settings.password)
      : "";
  } catch {
    throw new RssProxyFailure("RSS_PROXY_AUTH");
  }
}

type Proxy = Pick<Settings, "host" | "protocol" | "username" | "timeoutMs">;
function portTransport(settings: Proxy, password: string, port: number) {
  const timeout = Math.min(5000, settings.timeoutMs);
  const proxy = new Client(
    settings.protocol + "://" + settings.host + ":" + port,
    {
      connect: { lookup: publicLookup, timeout },
    },
  );
  const tls = buildConnector({ timeout });
  const authorization = settings.username
    ? "Basic " +
      Buffer.from(settings.username + ":" + password).toString("base64")
    : null;
  const agent = new Agent({
    connections: 2,
    connect(options, callback) {
      // Resolve each CONNECT target locally and tunnel to the checked public IP.
      // Keep the original origin on the HTTP layer and for TLS verification.
      void (async () => {
        const addresses = await publicAddresses(options.hostname);
        const { address, family } =
          addresses.find(({ family }) => family === 4) ?? addresses[0];
        const host =
          (family === 6 ? "[" + address + "]" : address) +
          ":" +
          (options.protocol === "https:" ? 443 : 80);
        const { socket, statusCode } = await proxy
          .connect({
            path: host,
            signal: AbortSignal.timeout(timeout),
            headers: {
              host,
              ...(authorization && { "proxy-authorization": authorization }),
            },
          })
          .catch(() => {
            throw new RssProxyFailure("RSS_PROXY_CONNECT");
          });
        if (statusCode !== 200 || !(socket instanceof Socket)) {
          socket.destroy();
          throw new RssProxyFailure(
            statusCode === 407 ? "RSS_PROXY_AUTH" : "RSS_PROXY_CONNECT",
          );
        }
        if (options.protocol === "https:") {
          tls({ ...options, httpSocket: socket }, callback);
        } else callback(null, socket);
      })().catch((error: Error) => callback(error, null));
    },
  });
  return {
    agent,
    async close() {
      await Promise.all([agent.destroy(), proxy.destroy()]);
    },
  };
}

const fallbackErrors = new Set([
  "TimeoutError",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function canFallbackToRssProxy(error: unknown) {
  return (
    error instanceof Error &&
    (fallbackErrors.has(error.name) ||
      ("code" in error &&
        typeof error.code === "string" &&
        fallbackErrors.has(error.code)))
  );
}

type ProxyConnection = { agent: Dispatcher; close(): Promise<void> };

export function createRssNetwork(
  db: PrismaClient,
  databaseUrl: string,
  transport: {
    direct?: Dispatcher;
    browser?: typeof fetchRssInBrowser;
    proxy?: (
      settings: Proxy,
      password: string,
      port: number,
    ) => ProxyConnection;
  } = {},
) {
  let revision: number | undefined;
  let password: string | null = "";
  let next = 0;
  let authBlockedUntil = 0;
  const cooling = new Map<number, number>();
  return {
    async batch(track: TrackTraffic) {
      const [settings, browser] = await Promise.all([
        readRssProxy(db),
        readRssBrowserSettings(db),
      ]);
      const useProxy = Boolean(settings && settings.mode !== "direct");
      const direct = feedTransport({
        dispatcher: transport.direct,
        timeoutMs: settings?.timeoutMs,
        track,
      });
      if (settings?.host && revision !== settings.revision) {
        password = await readProxyPassword(settings, databaseUrl).catch(
          () => null,
        );
        revision = settings.revision;
        cooling.clear();
        authBlockedUntil = 0;
        next = settings.firstPort;
      }
      const ports = new Map<number, ProxyConnection>();
      const request = (source?: RssBrowserSource): FeedRequest => {
        let sticky: number | undefined;
        return async (url, signal, validators) => {
          let requiresProxy = isGoogleNewsUrl(url);
          // Browser fallback uses a direct first attempt, even if the proxy alone was previously selected.
          if (
            !requiresProxy &&
            (browser.enabled || settings?.mode !== "proxy")
          ) {
            try {
              return await direct(url, signal, validators);
            } catch (error) {
              requiresProxy =
                error instanceof RssProxyFailure &&
                error.code === "RSS_GOOGLE_NEWS_PROXY_ONLY";
              if (
                signal.aborted ||
                (!requiresProxy && !canFallbackToRssProxy(error))
              )
                throw error;
              if (!requiresProxy && source && browser.enabled) {
                const alternate = await (
                  transport.browser ?? fetchRssInBrowser
                )(db, browser, source, url, signal, validators).catch(
                  () => null,
                );
                if (alternate) return alternate;
                signal.throwIfAborted();
              }
              if (!requiresProxy && !useProxy) throw error;
            }
          }
          if (!settings?.host || (!requiresProxy && !useProxy))
            throw new RssProxyFailure("RSS_PROXY_UNAVAILABLE");
          if (password === null) throw new RssProxyFailure("RSS_PROXY_AUTH");
          let lastError = new RssProxyFailure("RSS_PROXY_UNAVAILABLE");
          const used = new Set<number>();
          for (let attempt = 0; attempt < settings.attempts; attempt++) {
            signal.throwIfAborted();
            if (authBlockedUntil > Date.now())
              throw new RssProxyFailure("RSS_PROXY_AUTH");
            const now = Date.now();
            const available = (port: number) =>
              !used.has(port) && (cooling.get(port) ?? 0) <= now;
            let port =
              sticky !== undefined && available(sticky) ? sticky : undefined;
            for (
              let index = settings.firstPort;
              port === undefined && index <= settings.lastPort;
              index++
            ) {
              const candidate = next;
              next = next === settings.lastPort ? settings.firstPort : next + 1;
              if (available(candidate)) port = candidate;
            }
            if (port === undefined) break;
            used.add(port);
            const keepConnection = settings.rotation === "domain";
            if (keepConnection) sticky = port;
            let connection = ports.get(port);
            if (!connection) {
              connection = (transport.proxy ?? portTransport)(
                settings,
                password,
                port,
              );
              if (keepConnection) ports.set(port, connection);
            }
            try {
              return await feedTransport({
                dispatcher: connection.agent,
                route: "proxy",
                timeoutMs: settings.timeoutMs,
                track,
              })(url, signal, validators);
            } catch (error) {
              if (
                error instanceof RssProxyFailure &&
                error.code === "RSS_PROXY_AUTH"
              ) {
                authBlockedUntil = Date.now() + settings.cooldownSeconds * 1000;
                throw error;
              }
              if (
                signal.aborted ||
                (!(error instanceof RssProxyFailure) &&
                  !canFallbackToRssProxy(error))
              )
                throw error;
              cooling.set(port, Date.now() + settings.cooldownSeconds * 1000);
              if (sticky === port) sticky = undefined;
              lastError =
                error instanceof RssProxyFailure
                  ? error
                  : new RssProxyFailure("RSS_PROXY_CONNECT");
            } finally {
              if (!keepConnection) await connection.close();
            }
          }
          throw lastError;
        };
      };
      return {
        request,
        close: async () => {
          await Promise.all([...ports.values()].map((item) => item.close()));
        },
      };
    },
  };
}

// A manual check uses exactly one port and shares the scanner's network rules.
export function singleRssProxy(
  settings: Settings,
  databaseUrl: string,
  port: number,
): FeedRequest {
  return async (url, signal, validators) => {
    const transport = portTransport(
      settings,
      await readProxyPassword(settings, databaseUrl),
      port,
    );
    try {
      return await feedTransport({
        dispatcher: transport.agent,
        route: "proxy",
        timeoutMs: settings.timeoutMs,
      })(url, signal, validators);
    } finally {
      await transport.close();
    }
  };
}

export async function testRssProxy(
  settings: Settings,
  databaseUrl: string,
  port: number,
  signal: AbortSignal,
) {
  const started = Date.now();
  try {
    const response = await singleRssProxy(
      settings,
      databaseUrl,
      port,
    )("https://example.com/", signal);
    return {
      port,
      status: response.status,
      durationMs: Date.now() - started,
      error: null,
    };
  } catch (error) {
    return {
      port,
      status: null,
      durationMs: Date.now() - started,
      error:
        error instanceof RssProxyFailure ? error.code : "RSS_PROXY_TEST_FAILED",
    };
  }
}
