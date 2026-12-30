import { Prisma, type PrismaClient } from "@prisma/client";
import { publicLink } from "../collection/links";
import { rssCountries } from "./countries";
import { rssSettings } from "./refresh";
import { gdeltLagMs, gdeltMonitorId } from "./gdelt-queue";
import { gdeltMinuteMs } from "./gdelt-stream";

export async function rssActivity(db: PrismaClient) {
  const [settings, countries] = await Promise.all([
    rssSettings(db),
    rssCountries(db),
  ]);
  const enabled = countries
    .filter(({ enabled }) => enabled)
    .map(({ country }) => country);
  const eligible =
    settings.enabled && enabled.length
      ? Prisma.sql`d.country IN (${Prisma.join(enabled)})`
      : Prisma.sql`false`;
  const stages = await db.$queryRaw<{ status: string; count: number }[]>`
    SELECT CASE
      WHEN NOT (${eligible}) OR NOT coalesce(f.enabled, true) THEN 'paused'
      WHEN f.lease IS NOT NULL AND f."nextAt" > now() THEN coalesce(f.phase, 'fetching')
      WHEN f."lastError" = 'FEED_NOT_FOUND' THEN 'no_feed'
      WHEN f."lastError" IS NOT NULL THEN 'retry'
      WHEN f."nextAt" IS NULL OR f."nextAt" <= now() THEN 'queued'
      ELSE 'scheduled'
    END AS status, count(*)::int AS count
    FROM "MediaDomain" d LEFT JOIN "RssFeed" f USING (domain)
    WHERE d.kind = 'media' AND d.country IS NOT NULL
    GROUP BY 1
  `;
  const [articles, latest, recent, gdeltArticles, gdeltMonitor, gdeltDeferred] =
    await Promise.all([
      db.rssArticle.count(),
      db.rssFeed.aggregate({ _max: { successAt: true } }),
      db.rssFeed.findMany({
        take: 12,
        where: {
          source: { kind: "media" },
          OR: [{ lastError: { not: null } }, { lease: { not: null } }],
        },
        orderBy: [
          { scanStartedAt: { sort: "desc", nulls: "last" } },
          { domain: "asc" },
        ],
        select: {
          domain: true,
          phase: true,
          scanStartedAt: true,
          checkedAt: true,
          lastError: true,
          nextAt: true,
          enabled: true,
          lease: true,
          source: { select: { country: true } },
        },
      }),
      db.gdeltArticle.count(),
      db.gdeltMonitor.findUnique({
        where: { id: gdeltMonitorId },
        select: {
          files: true,
          missingFiles: true,
          lastMatches: true,
          lastDomains: true,
          nextMinute: true,
          currentMinute: true,
          startedAt: true,
          processedAt: true,
          lastFileMinute: true,
          lastFailedMinute: true,
          nextAt: true,
          lastError: true,
          lease: true,
        },
      }),
      db.gdeltRetryFile.count(),
    ]);
  const now = Date.now();
  return {
    enabled: settings.enabled,
    enabledCountries: enabled.length,
    articles,
    gdelt: {
      enabled: settings.gdeltEnabled,
      articles: gdeltArticles,
      deferred: gdeltDeferred,
      progress: gdeltMonitor && {
        ...gdeltMonitor,
        lease: undefined,
        processing: Boolean(gdeltMonitor.lease && +gdeltMonitor.nextAt > now),
        backlogMinutes: Math.max(
          0,
          Math.floor(
            (now - gdeltLagMs - +gdeltMonitor.nextMinute) / gdeltMinuteMs,
          ),
        ),
      },
    },
    latestSuccess: latest._max.successAt,
    stages: Object.fromEntries(
      stages.map(({ status, count }) => [status, count]),
    ),
    recent: recent.map(
      ({ lease, source, enabled: sourceEnabled, phase, ...feed }) => ({
        ...feed,
        country: source.country,
        paused:
          !settings.enabled ||
          !sourceEnabled ||
          !enabled.includes(source.country ?? ""),
        phase: lease && +feed.nextAt > now ? (phase ?? "fetching") : null,
      }),
    ),
  };
}

export const rssFeedTelemetry = {
  checkedAt: true,
  successAt: true,
  lastError: true,
  nextAt: true,
  failures: true,
  phase: true,
  scanStartedAt: true,
  lastDurationMs: true,
  lastHttpStatus: true,
  lastItemCount: true,
} satisfies Prisma.RssFeedSelect;

export async function rssFeedArticles(db: PrismaClient, domain: string) {
  const rows = await db.rssArticle.findMany({
    where: { domain },
    orderBy: [{ publishedAt: "desc" }, { key: "asc" }],
    take: 12,
    select: { key: true, url: true, title: true, publishedAt: true },
  });
  return rows.map(({ url, ...entry }) => ({
    ...entry,
    url: publicLink(url)?.href ?? null,
  }));
}
