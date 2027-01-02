import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type PrismaClient, type RssFeed } from "@prisma/client";
import { z } from "zod";
import {
  googleNewsRedirect,
  googleNewsRssSearch,
  isGoogleNewsRssSearch,
  publicRssParameters,
} from "../../../../browser-extension/rss-url.mjs";
import { publicLink } from "../collection/links";
import { publicAddresses, type FeedRequest } from "./network";
import { rssTrafficBatch } from "./traffic";

export const rssBrowserSettingsId = "rss";
export const rssBrowserDefaults = {
  enabled: false,
  accountsDefault: false,
  waitSeconds: 10,
  pollSeconds: 4,
  perAccount: 2,
  maxKiB: 512,
};
export const rssBrowserInput = z
  .strictObject({
    enabled: z.boolean(),
    accountsDefault: z.boolean(),
    waitSeconds: z.int().min(5).max(15),
    pollSeconds: z.int().min(3).max(6),
    perAccount: z.int().min(1).max(4),
    maxKiB: z.int().min(64).max(768),
  })
  .refine(({ waitSeconds, pollSeconds }) => waitSeconds >= pollSeconds + 2);

type Settings = z.infer<typeof rssBrowserInput>;
export type RssBrowserSource = Pick<
  RssFeed,
  "domain" | "url" | "additionalUrls"
>;
const scopes = ["companion.connect", "daily_links.view"];
const recentlySeenMs = 45_000;
const graceMs = 30_000;
const googleNewsMinBrowserPatch = 9;
const googleNewsWaitMs = 25_000;
const googleNewsFetchMaxMs = 18_000;

export function browserRssVersion(version?: string, minPatch = 5) {
  const [major = 0, minor = 0, patch = 0] = (version ?? "")
    .split(".")
    .map(Number);
  return major > 0 || minor > 5 || (minor === 5 && patch >= minPatch);
}

export async function readRssBrowserSettings(
  db: Prisma.TransactionClient,
): Promise<Settings> {
  const settings = await db.rssBrowserSettings.findUnique({
    where: { id: rssBrowserSettingsId },
  });
  if (!settings) return rssBrowserDefaults;
  const {
    enabled,
    accountsDefault,
    waitSeconds,
    pollSeconds,
    perAccount,
    maxKiB,
  } = settings;
  return {
    enabled,
    accountsDefault,
    waitSeconds,
    pollSeconds,
    perAccount,
    maxKiB,
  };
}

export function browserRssAccount(
  override: boolean | null,
  settings: Settings,
) {
  return settings.enabled && (override ?? settings.accountsDefault);
}

function activeBrowserWhere(
  settings: Settings,
): Prisma.CompanionBrowserWhereInput {
  return {
    lastRssSeenAt: { gte: new Date(Date.now() - recentlySeenMs) },
    token: {
      revokedAt: null,
      expiresAt: { gt: new Date() },
      scopes: { hasSome: scopes },
      user: {
        status: "ACTIVE",
        OR: [
          { rssBrowserEnabled: true },
          ...(settings.accountsDefault ? [{ rssBrowserEnabled: null }] : []),
        ],
      },
    },
  };
}

export function countRssBrowsers(db: PrismaClient, settings: Settings) {
  return settings.enabled
    ? db.companionBrowser.count({ where: activeBrowserWhere(settings) })
    : Promise.resolve(0);
}

function publicBrowserFeedUrl(input: string) {
  const url = publicLink(input);
  if (
    !url ||
    url.protocol !== "https:" ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) ||
    !publicRssParameters(url)
  )
    return null;
  url.hash = "";
  return url;
}

export function browserFeedUrl(input: string, source: RssBrowserSource) {
  const url = publicBrowserFeedUrl(input);
  if (!url) return null;
  const host = url.hostname.replace(/\.$/, "");
  const registered =
    host === source.domain ||
    host.endsWith("." + source.domain) ||
    (isGoogleNewsRssSearch(url) &&
      url.searchParams.get("q")?.split(" ", 1)[0] ===
        "site:" + source.domain) ||
    [source.url, ...source.additionalUrls].some(
      (value) => value && publicBrowserFeedUrl(value)?.href === url.href,
    );
  return registered ? url : null;
}

export class RssBrowserFailure extends Error {
  constructor(
    readonly code:
      | "RSS_BROWSER_DISABLED"
      | "RSS_BROWSER_OFFLINE"
      | "RSS_BROWSER_UPDATE_REQUIRED"
      | "RSS_BROWSER_UNSUPPORTED_URL"
      | "RSS_BROWSER_DNS"
      | "RSS_BROWSER_TIMEOUT"
      | "RSS_BROWSER_REQUEST_FAILED",
    readonly browserFailure?: z.infer<typeof rssBrowserFailureDetails>,
  ) {
    super(code);
  }
}

const rssBrowserFailureDetails = z.strictObject({
  reason: z.enum(["timeout", "network", "redirect", "too_large"]),
  timeoutMs: z.int().min(100).max(googleNewsFetchMaxMs),
  networkCode: z
    .string()
    .regex(/^net::ERR_[A-Z0-9_]{1,60}$/)
    .optional(),
});

export const rssBrowserResult = z.strictObject({
  jobId: z.uuid(),
  leaseId: z.uuid(),
  status: z.int().min(200).max(599).nullable(),
  finalUrl: z.string().max(4096).optional(),
  body: z.string().max(1_048_576),
  etag: z
    .string()
    .max(512)
    .refine((value) => !/[\r\n]/.test(value))
    .nullable(),
  lastModified: z
    .string()
    .max(128)
    .refine((value) => !/[\r\n]/.test(value))
    .nullable(),
  contentType: z.string().max(256).nullable(),
  retryAfter: z.string().max(128).nullable(),
  links: z.string().max(4096),
  responseBytes: z
    .int()
    .min(0)
    .max(16 * 1024 * 1024),
  headerBytes: z
    .int()
    .min(0)
    .max(64 * 1024),
  failure: rssBrowserFailureDetails.optional(),
});

type BrowserResult = z.infer<typeof rssBrowserResult>;
function resultResponse(url: string, result: BrowserResult) {
  if (result.status === null) return null;
  const destination = result.finalUrl
    ? googleNewsRedirect(new URL(url), result.finalUrl)
    : null;
  const raw = Buffer.from(result.body, "base64");
  const charset =
    result.contentType?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
    raw
      .subarray(0, 256)
      .toString("latin1")
      .match(/<\?xml[^>]*encoding=["']([\w-]+)/i)?.[1] ??
    (raw[0] === 255 && raw[1] === 254
      ? "utf-16le"
      : raw[0] === 254 && raw[1] === 255
        ? "utf-16be"
        : "utf-8");
  let body: string;
  try {
    body = new TextDecoder(charset).decode(raw);
  } catch {
    body = raw.toString("utf8");
  }
  const header = result.retryAfter;
  const now = Date.now();
  const retry =
    header &&
    (/^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header));
  return {
    url: destination?.href ?? url,
    status: result.status,
    body,
    links: result.links,
    etag: result.etag,
    lastModified: result.lastModified,
    retryAt:
      typeof retry === "number" && Number.isFinite(retry) && retry > now
        ? new Date(Math.min(retry, now + 7 * 86400_000))
        : null,
  };
}

async function requestBrowserRss(
  db: PrismaClient,
  settings: Settings,
  url: URL | null,
  signal: AbortSignal,
  options: {
    validators?: Parameters<FeedRequest>[2];
    resolvePublic?: typeof publicAddresses;
    manualCheck?: boolean;
  } = {},
) {
  if (!settings.enabled) throw new RssBrowserFailure("RSS_BROWSER_DISABLED");
  if (!url) throw new RssBrowserFailure("RSS_BROWSER_UNSUPPORTED_URL");
  signal.throwIfAborted();
  const googleNews = isGoogleNewsRssSearch(url);
  const browsers = await db.companionBrowser.findMany({
    where: activeBrowserWhere(settings),
    select: { version: true },
    ...(googleNews ? {} : { take: 1 }),
  });
  if (!browsers.length) throw new RssBrowserFailure("RSS_BROWSER_OFFLINE");
  if (
    googleNews &&
    !browsers.some(({ version }) =>
      browserRssVersion(version ?? undefined, googleNewsMinBrowserPatch),
    )
  )
    throw new RssBrowserFailure("RSS_BROWSER_UPDATE_REQUIRED");

  const {
    validators,
    resolvePublic = publicAddresses,
    manualCheck = false,
  } = options;
  const waitMs = googleNews ? googleNewsWaitMs : settings.waitSeconds * 1000;
  const expiresAt = new Date(Date.now() + waitMs);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
  try {
    await Promise.race([
      resolvePublic(url.hostname),
      delay(waitMs, undefined, { signal: deadline }),
    ]);
    deadline.throwIfAborted();
  } catch {
    throw new RssBrowserFailure(
      deadline.aborted ? "RSS_BROWSER_TIMEOUT" : "RSS_BROWSER_DNS",
    );
  }

  const task = await db.rssBrowserJob.create({
    data: {
      url: url.href,
      etag: validators?.etag?.slice(0, 512),
      lastModified: validators?.lastModified?.slice(0, 128),
      maxBytes: settings.maxKiB * 1024,
      expiresAt,
      manualCheck,
    },
    select: { id: true },
  });
  try {
    while (!deadline.aborted) {
      await delay(350, undefined, { signal: deadline });
      const row = await db.rssBrowserJob.findUnique({
        where: { id: task.id },
        select: { completedAt: true, expiresAt: true, result: true },
      });
      if (!row) break;
      if (row.completedAt) {
        const result = rssBrowserResult.safeParse(row.result);
        const response = result.success
          ? resultResponse(url.href, result.data)
          : null;
        if (response) return response;
        throw new RssBrowserFailure(
          "RSS_BROWSER_REQUEST_FAILED",
          result.success ? result.data.failure : undefined,
        );
      }
      if (row.expiresAt <= new Date()) break;
    }
  } catch (error) {
    if (!deadline.aborted) throw error;
  } finally {
    await db.rssBrowserJob.updateMany({
      where: { id: task.id },
      data: { expiresAt: new Date(), result: Prisma.DbNull },
    });
  }
  throw new RssBrowserFailure("RSS_BROWSER_TIMEOUT");
}

export async function fetchRssInBrowser(
  db: PrismaClient,
  settings: Settings,
  source: RssBrowserSource,
  input: string,
  signal: AbortSignal,
  validators: Parameters<FeedRequest>[2],
  resolvePublic = publicAddresses,
) {
  try {
    return await requestBrowserRss(
      db,
      settings,
      browserFeedUrl(input, source),
      signal,
      { validators, resolvePublic },
    );
  } catch (error) {
    if (!(error instanceof RssBrowserFailure) && !signal.aborted) throw error;
    return null;
  }
}

export function browserRssProbe(
  db: PrismaClient,
  settings: Settings,
): FeedRequest {
  return (input, signal) =>
    requestBrowserRss(db, settings, publicBrowserFeedUrl(input), signal, {
      manualCheck: true,
    });
}

type Client = {
  userId: string;
  tokenId: string;
  clientId: string;
  version?: string;
};
export async function exchangeRssBrowser(
  db: PrismaClient,
  client: Client,
  result?: BrowserResult,
) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(190482, hashtext(${"rss-browser:" + client.userId}))`;
    const settings = await readRssBrowserSettings(tx);
    const now = new Date();
    const token = await tx.apiToken.findFirst({
      where: {
        id: client.tokenId,
        userId: client.userId,
        revokedAt: null,
        expiresAt: { gt: now },
        user: { status: "ACTIVE" },
      },
      select: { user: { select: { rssBrowserEnabled: true } } },
    });
    if (!token) return { enabled: false };
    const allowed = browserRssAccount(token.user.rssBrowserEnabled, settings);
    if (!allowed && !result) return { enabled: false };
    const browserKey = { tokenId: client.tokenId, clientId: client.clientId };
    if (allowed)
      await tx.companionBrowser.upsert({
        where: { tokenId_clientId: browserKey },
        create: {
          ...browserKey,
          version: client.version,
          lastSeenAt: now,
          lastRssSeenAt: now,
        },
        update: { lastRssSeenAt: now, version: client.version },
      });

    if (result) {
      const where = {
        id: result.jobId,
        leaseId: result.leaseId,
        ...browserKey,
        userId: client.userId,
        completedAt: null,
        expiresAt: { gt: new Date(+now - graceMs) },
      };
      const job = await tx.rssBrowserJob.findFirst({
        where,
        select: {
          assignedAt: true,
          url: true,
          expiresAt: true,
          maxBytes: true,
          manualCheck: true,
        },
      });
      if (job?.assignedAt) {
        const bodyBytes = Buffer.byteLength(result.body, "base64");
        const valid =
          bodyBytes <= job.maxBytes &&
          (!result.body ||
            (/^[A-Za-z0-9+/]+={0,2}$/.test(result.body) &&
              result.body.length % 4 === 0));
        const saved = await tx.rssBrowserJob.updateMany({
          where,
          data: {
            completedAt: now,
            result:
              allowed && valid && job.expiresAt > now ? result : Prisma.DbNull,
          },
        });
        if (saved.count && !job.manualCheck) {
          const traffic = rssTrafficBatch(tx);
          traffic.track("extension", job.assignedAt, {
            requests: 1,
            networkErrors: valid && result.status !== null ? 0 : 1,
            requestBytes: Buffer.byteLength(job.url) + 128,
            responseHeaders: result.headerBytes,
            responseBody: Math.min(
              result.responseBytes,
              job.maxBytes + 64 * 1024,
            ),
          });
          await traffic.save();
        }
      }
    }

    if (!allowed) return { enabled: false };
    const enabled = { enabled: true, pollMs: settings.pollSeconds * 1000 };
    if (result) return enabled;
    const available = await tx.rssBrowserJob.findFirst({
      where: { leaseId: null, expiresAt: { gt: new Date(+now + 2000) } },
      select: { id: true },
    });
    if (!available) return enabled;
    const assignments = await tx.rssBrowserJob.findMany({
      where: {
        userId: client.userId,
        completedAt: null,
        expiresAt: { gt: now },
      },
      select: { tokenId: true, clientId: true },
    });
    if (
      assignments.length >= settings.perAccount ||
      assignments.some(
        (job) =>
          job.tokenId === client.tokenId && job.clientId === client.clientId,
      )
    )
      return enabled;
    const leaseId = randomUUID();
    const [job] = await tx.$queryRaw<
      {
        id: string;
        url: string;
        maxBytes: number;
        etag: string | null;
        lastModified: string | null;
        expiresAt: Date;
      }[]
    >`
      WITH due AS (
        SELECT id FROM "RssBrowserJob" WHERE "leaseId" IS NULL AND "expiresAt" > now() + interval '2 seconds'
          AND (${browserRssVersion(client.version, googleNewsMinBrowserPatch)} OR url NOT LIKE ${googleNewsRssSearch + "?%"})
        ORDER BY "manualCheck" DESC, "expiresAt", id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE "RssBrowserJob" j SET "leaseId" = ${leaseId}::uuid, "tokenId" = ${client.tokenId}::uuid,
        "userId" = ${client.userId}::uuid, "clientId" = ${client.clientId}, "assignedAt" = now()
      FROM due WHERE j.id = due.id
      RETURNING j.id, j.url, j."maxBytes", j.etag, j."lastModified", j."expiresAt"
    `;
    if (!job) return enabled;
    const googleNews = job.url.startsWith(googleNewsRssSearch + "?");
    const maxFetchMs = googleNews ? googleNewsFetchMaxMs : 8000;
    const returnMs = googleNews ? 2200 : 1200;
    return {
      ...enabled,
      job: {
        ...job,
        leaseId,
        failureDetails: browserRssVersion(client.version, 8),
        reportFinalUrl:
          googleNews &&
          browserRssVersion(client.version, googleNewsMinBrowserPatch),
        timeoutMs: Math.max(
          600,
          Math.min(maxFetchMs, +job.expiresAt - Date.now() - returnMs),
        ),
      },
    };
  });
}
