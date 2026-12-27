import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient, type RssFeed } from "@prisma/client";
import { gotoKey } from "../collection/links";
import { rssCountries } from "./countries";
import { socialMediaHost } from "../media-regionality";
import { fetchFeed, type FeedRequest, type FeedResponse } from "./network";
import { linkedFeeds, parseFeed, type ParsedFeed, type RssItem } from "./parse";
import {
  defaultRssSettings,
  rssRetentionStart,
  rssSettingsId,
} from "./settings";

class FeedError extends Error {
  constructor(
    readonly code: string,
    readonly retryAt: Date | null = null,
  ) {
    super(code);
  }
}

type LoadedFeed = { response: FeedResponse; feed: ParsedFeed | null };
const conventional = [
  "/feed/",
  "/rss.xml",
  "/rss",
  "/feed",
  "/feed.xml",
  "/atom.xml",
  "/index.xml",
  "/?feed=rss2",
  "/rss/index.xml",
  "/rss/feed.xml",
  "/feeds/posts/default?alt=rss",
  "/feeds/all.xml",
  "/feed.json",
];

function retryRequested(response: FeedResponse) {
  if (response.status === 429 || (response.status === 503 && response.retryAt))
    throw new FeedError("HTTP_" + response.status, response.retryAt);
}

async function discover(
  domain: string,
  request: FeedRequest,
  signal: AbortSignal,
): Promise<LoadedFeed> {
  const tried = new Set<string>();
  const probe = async (url: string) => {
    if (signal.aborted || tried.has(url)) return null;
    tried.add(url);
    const response = await request(url, signal).catch(() => null);
    if (response) retryRequested(response);
    return response && response.status >= 200 && response.status < 300
      ? response
      : null;
  };
  const origins = [
    `https://${domain}/`,
    `https://www.${domain}/`,
    `http://${domain}/`,
  ];
  const candidateUrls = new Set<string>();
  for (const homepage of origins) {
    const response = await probe(homepage);
    if (!response) continue;
    const feed = parseFeed(response.body, response.url);
    if (feed) return { response, feed };
    for (const url of linkedFeeds(
      response.body,
      response.url,
      response.links,
    )) {
      const candidate = await probe(url);
      if (!candidate) continue;
      const linked = parseFeed(candidate.body, candidate.url);
      if (linked) return { response: candidate, feed: linked };
    }
    for (const path of conventional)
      candidateUrls.add(new URL(path, response.url).href);
    // The final origin already includes any redirect to www or HTTPS.
    if (new URL(response.url).origin !== new URL(homepage).origin) break;
  }
  if (!candidateUrls.size)
    for (const path of conventional)
      for (const origin of origins)
        candidateUrls.add(new URL(path, origin).href);
  for (const url of [...candidateUrls].slice(0, 22)) {
    const response = await probe(url);
    if (!response) continue;
    const feed = parseFeed(response.body, response.url);
    if (feed) return { response, feed };
  }
  throw new FeedError(signal.aborted ? "RSS_TIMEOUT" : "FEED_NOT_FOUND");
}

async function loadFeed(
  source: RssFeed,
  request: FeedRequest,
  signal: AbortSignal,
): Promise<LoadedFeed> {
  if (!source.url) return discover(source.domain, request, signal);
  const response = await request(source.url, signal, source).catch(() => null);
  if (response) {
    retryRequested(response);
    if (response.status === 304) return { response, feed: null };
    if (response.status >= 200 && response.status < 300) {
      const feed = parseFeed(response.body, response.url);
      if (feed) return { response, feed };
      if (source.manual) throw new FeedError("INVALID_FEED");
    } else if (source.manual || ![404, 410].includes(response.status)) {
      throw new FeedError("HTTP_" + response.status);
    }
  }
  if (!response && (source.manual || source.failures < 2))
    throw new FeedError("RSS_NETWORK");
  return discover(source.domain, request, signal);
}

async function collectFeedArticles(
  source: RssFeed,
  request: FeedRequest,
  signal: AbortSignal,
) {
  const { response, feed } = await loadFeed(source, request, signal);
  const items = [...(feed?.items ?? [])];
  const seen = new Set([response.url]);
  let page = feed;
  for (
    let count = 0;
    count < 2 && page?.next && !seen.has(page.next) && !signal.aborted;
    count++
  ) {
    seen.add(page.next);
    const next = await request(page.next, signal).catch(() => null);
    if (
      !next ||
      next.status < 200 ||
      next.status >= 300 ||
      (seen.has(next.url) && next.url !== page.next)
    )
      break;
    seen.add(next.url);
    page = parseFeed(next.body, next.url);
    if (page) items.push(...page.items);
  }
  return { response, items };
}

async function storeItems(
  tx: Prisma.TransactionClient,
  source: RssFeed,
  articles: RssItem[],
  cutoff: Date,
  scannedAt: Date,
) {
  const { domain, undatedFirstSeen } = source;
  const unique = new Map<string, RssItem>();
  for (const article of articles) {
    const key = gotoKey(article.url);
    if (article.publishedAt || !unique.has(key)) unique.set(key, article);
  }
  const undatedKeys = [...unique]
    .filter(([, article]) => !article.publishedAt)
    .map(([key]) => key);
  const existing = new Map(
    undatedKeys.length
      ? (
          await tx.rssArticle.findMany({
            where: { domain, key: { in: undatedKeys } },
            select: { key: true, publishedAt: true },
          })
        ).map(({ key, publishedAt }) => [key, publishedAt])
      : [],
  );
  const previous =
    undatedFirstSeen &&
    typeof undatedFirstSeen === "object" &&
    !Array.isArray(undatedFirstSeen)
      ? undatedFirstSeen
      : {};
  const firstSeen: Record<string, number> = {};
  const rows = [];
  const expiredKeys = [];
  const latest = scannedAt.getTime() + 300_000;
  for (const [key, article] of unique) {
    const remembered = previous[key];
    const date =
      article.publishedAt ??
      existing.get(key) ??
      (typeof remembered === "number" ? new Date(remembered) : scannedAt);
    if (!article.publishedAt || typeof remembered === "number")
      firstSeen[key] = date.getTime();
    if (date < cutoff) {
      if (article.publishedAt) expiredKeys.push(key);
    } else if (date.getTime() <= latest)
      rows.push(
        Prisma.sql`(${domain}, ${key}, ${article.url}, ${article.title}, ${article.description}, ${date})`,
      );
  }
  if (expiredKeys.length)
    await tx.rssArticle.deleteMany({
      where: { domain, key: { in: expiredKeys } },
    });
  for (let start = 0; start < rows.length; start += 250) {
    await tx.$executeRaw`
      INSERT INTO "RssArticle" (domain, key, url, title, description, "publishedAt")
      VALUES ${Prisma.join(rows.slice(start, start + 250))}
      ON CONFLICT (domain, key) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description,
        "publishedAt" = EXCLUDED."publishedAt"
    `;
  }
  // Keep only dates for undated links still in the feed, even after their articles expire.
  if (undatedKeys.length || Object.keys(previous).length)
    await tx.rssFeed.update({
      where: { domain },
      data: { undatedFirstSeen: firstSeen },
    });
}

export async function rssSettings(db: Prisma.TransactionClient) {
  return (
    (await db.rssSettings.findUnique({ where: { id: rssSettingsId } })) ??
    defaultRssSettings
  );
}

async function scanInterval(
  tx: Prisma.TransactionClient,
  { domain, lease }: { domain: string; lease: string },
) {
  const [feed] = await tx.$queryRaw<{ minutes: number }[]>`
    SELECT coalesce(
      f."intervalMins",
      (SELECT "intervalMins" FROM "RssSettings" WHERE id = ${rssSettingsId}),
      ${defaultRssSettings.intervalMins}::int
    ) AS minutes
    FROM "RssFeed" f WHERE f.domain = ${domain} AND f.lease = ${lease}::uuid
    FOR UPDATE OF f
  `;
  return feed ? feed.minutes * 60_000 : null;
}

export async function refreshRss(
  db: PrismaClient,
  signal: AbortSignal,
  request: FeedRequest = fetchFeed,
) {
  const settings = await rssSettings(db);
  const cutoff = rssRetentionStart(
    new Date(),
    settings.retentionDays,
    settings.timezone,
  );
  await db.rssArticle.deleteMany({ where: { publishedAt: { lt: cutoff } } });
  if (!settings.enabled || signal.aborted) return;
  const countries = (await rssCountries(db))
    .filter(({ enabled }) => enabled)
    .map(({ country }) => country);
  if (!countries.length || signal.aborted) return;
  await db.$executeRaw`
    INSERT INTO "RssFeed" (domain)
    SELECT domain FROM "MediaDomain" WHERE kind = 'media' AND country IN (${Prisma.join(countries)})
    ON CONFLICT DO NOTHING
  `;
  const lease = randomUUID();
  const selected = await db.$queryRaw<RssFeed[]>`
    WITH due AS (
      SELECT f.domain FROM "RssFeed" f JOIN "MediaDomain" d ON d.domain = f.domain
      WHERE f.enabled AND f."nextAt" <= now() AND d.kind = 'media' AND d.country IN (${Prisma.join(countries)})
      ORDER BY f."nextAt", f.domain LIMIT 4 FOR UPDATE OF f SKIP LOCKED
    )
    UPDATE "RssFeed" f SET lease = ${lease}::uuid, "nextAt" = now() + interval '2 minutes',
      "scanStartedAt" = now(), phase = CASE WHEN f.url IS NULL THEN 'discovering' ELSE 'fetching' END
    FROM due WHERE f.domain = due.domain RETURNING f.*
  `;
  for (const result of await Promise.allSettled(
    selected.map(async (source) => {
      const where = { domain: source.domain, lease };
      const elapsed = () =>
        Math.max(
          0,
          Date.now() - (source.scanStartedAt?.getTime() ?? Date.now()),
        );
      try {
        if (socialMediaHost(source.domain))
          throw new FeedError("FEED_NOT_FOUND");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
        const { response, items } = await collectFeedArticles(
          source,
          request,
          deadline,
        );
        if (signal.aborted) return;
        const phase = await db.rssFeed.updateMany({
          where,
          data: { phase: "saving" },
        });
        if (!phase.count) return;
        const now = new Date();
        await db.$transaction(async (tx) => {
          const interval = await scanInterval(tx, where);
          if (interval === null) return;
          const saved = await tx.rssFeed.updateMany({
            where,
            data: {
              url: source.manual ? source.url : response.url,
              lease: null,
              phase: null,
              lastDurationMs: elapsed(),
              lastHttpStatus: response.status,
              ...(response.status !== 304 && { lastItemCount: items.length }),
              checkedAt: now,
              successAt: now,
              lastError: null,
              failures: 0,
              nextAt: new Date(now.getTime() + interval),
              etag:
                response.etag ?? (response.status === 304 ? source.etag : null),
              lastModified:
                response.lastModified ??
                (response.status === 304 ? source.lastModified : null),
            },
          });
          if (saved.count && response.status !== 304)
            await storeItems(tx, source, items, cutoff, now);
        });
      } catch (error) {
        if (signal.aborted) return;
        const failure =
          error instanceof FeedError
            ? error
            : new FeedError("RSS_REFRESH_FAILED");
        const now = new Date();
        await db.$transaction(async (tx) => {
          const interval = await scanInterval(tx, where);
          if (interval === null) return;
          const backoff =
            failure.code === "FEED_NOT_FOUND"
              ? Math.max(interval, 86_400_000)
              : Math.max(
                  interval,
                  Math.min(
                    86_400_000,
                    30_000 * 2 ** Math.min(source.failures + 1, 12),
                  ),
                );
          await tx.rssFeed.updateMany({
            where,
            data: {
              lease: null,
              phase: null,
              lastDurationMs: elapsed(),
              lastHttpStatus: failure.code.startsWith("HTTP_")
                ? Number(failure.code.slice(5))
                : null,
              checkedAt: now,
              failures: { increment: 1 },
              lastError: failure.code,
              nextAt: new Date(
                Math.max(
                  now.getTime() + backoff,
                  failure.retryAt?.getTime() ?? 0,
                ),
              ),
            },
          });
        });
      }
    }),
  ))
    if (result.status === "rejected")
      console.error("RSS source update failed.");
  if (signal.aborted)
    await db.rssFeed.updateMany({
      where: { lease },
      data: { lease: null, phase: null, nextAt: new Date() },
    });
}
