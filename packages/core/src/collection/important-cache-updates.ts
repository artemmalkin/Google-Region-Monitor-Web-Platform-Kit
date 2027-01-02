import { Prisma, type PrismaClient } from "@prisma/client";
import { setImmediate as yieldToWorker } from "node:timers/promises";
import { profileLock } from "../access";
import { socialMediaHost } from "../media-regionality";
import { gdeltCountry } from "../rss/countries";
import { googleNewsArticle } from "../rss/google-news";
import { rssSettings } from "../rss/refresh";
import {
  routedReportWindow,
  rssKeywordsInput,
  rssRetentionStart,
  rssSearchWindow,
} from "../rss/settings";
import { searchDatesSchema } from "../generation";
import { taskLock } from "../tasks";
import {
  appendRoutedArticles,
  isRenderedReport,
  type RoutedReportItem,
} from "./report";
import {
  augmentationData,
  commitAugmentation,
  latestGlobalReport,
  readGlobalReport,
} from "./report-augmentation";
import { routedMatcher, routingProfile } from "./routed-articles";
import { object } from "./results";

type CacheRow = Pick<
  RoutedReportItem,
  "url" | "title" | "snippet" | "detectedAt" | "source" | "publisherDomain"
> & {
  domain: string;
  context?: string;
};

async function* cachePages<T extends { domain: string; key: string }>(
  read: (cursor: { domain: string; key: string } | undefined) => Promise<T[]>,
) {
  let cursor: { domain: string; key: string } | undefined;
  for (;;) {
    const rows = await read(cursor);
    yield* rows;
    const last = rows.at(-1);
    if (!last || rows.length < 200) return;
    cursor = { domain: last.domain, key: last.key };
  }
}

async function* readCache(
  db: PrismaClient,
  domains: string[],
  cutoff: Date,
  now: Date,
): AsyncGenerator<CacheRow> {
  const dates = { gte: cutoff, lte: now };
  const shared = { domain: true, key: true, url: true, title: true } as const;
  const page = (cursor: { domain: string; key: string } | undefined) => ({
    take: 200,
    orderBy: [{ domain: "asc" as const }, { key: "asc" as const }],
    ...(cursor && { skip: 1, cursor: { domain_key: cursor } }),
  });
  for await (const { description, publishedAt, ...row } of cachePages(
    (cursor) =>
      db.rssArticle.findMany({
        ...page(cursor),
        where: {
          domain: { in: domains },
          publishedAt: dates,
          feed: { enabled: true },
        },
        select: { ...shared, description: true, publishedAt: true },
      }),
  ))
    yield {
      ...row,
      snippet: description,
      detectedAt: publishedAt,
      source: "rss",
      ...(googleNewsArticle(row.url) && { publisherDomain: row.domain }),
    };

  for await (const { description, ...row } of cachePages((cursor) =>
    db.gdeltArticle.findMany({
      ...page(cursor),
      where: { domain: { in: domains }, detectedAt: dates },
      select: { ...shared, description: true, context: true, detectedAt: true },
    }),
  ))
    yield { ...row, snippet: description, source: "gdelt" };

  yield* cachePages((cursor) =>
    db.routedArticle.findMany({
      ...page(cursor),
      where: { domain: { in: domains }, detectedAt: dates },
      select: { ...shared, snippet: true, detectedAt: true },
    }),
  );
}

type ReportTarget = {
  profileId: string;
  profileRevision: number;
  config: Prisma.JsonValue;
  id: string;
  generatedAt: Date;
  period: string | null;
  region: string | null;
  dateRange: Prisma.JsonValue;
};

export async function refreshImportantCacheReports(
  db: PrismaClient,
  secret: string,
  now = new Date(),
) {
  const queued = await db.reportCacheUpdate.findMany({
    orderBy: [{ queuedAt: "asc" }, { domain: "asc" }],
    take: 8,
    select: { domain: true, revision: true },
  });
  if (!queued.length) return;
  const sources = await db.mediaDomain.findMany({
    where: {
      domain: { in: queued.map(({ domain }) => domain) },
      kind: "media",
      country: { not: null },
    },
    select: { domain: true, country: true },
  });
  const countryByDomain = new Map(
    sources
      .filter(({ domain }) => !socialMediaHost(domain))
      .map(({ domain, country }) => [domain, gdeltCountry(country ?? "")]),
  );
  const countries = new Set(countryByDomain.values());
  const targets = countries.size
    ? await db.$queryRaw<ReportTarget[]>`
    SELECT p.id AS "profileId", p."currentRevision" AS "profileRevision", r."configJson" AS config,
      v.id, v."generatedAt", v.content->>'period' AS period, v.content->'dateRange' AS "dateRange",
      v.content->'options'->>'region' AS region
    FROM "Profile" p
    JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
    JOIN "Report" report ON report.key = 'profile:' || p.id
    JOIN LATERAL (
      SELECT id, "generatedAt", content FROM "ReportVersion"
      WHERE "reportId" = report.id AND status IN ('SUCCESS', 'PARTIAL') ORDER BY version DESC LIMIT 1
    ) v ON true
    WHERE p."isActive" AND p."deletedAt" IS NULL
      AND jsonb_typeof(r."configJson"->'importantKeywords') = 'array'
  `
    : [];
  const eligible = targets.flatMap((target) => {
    const profile = routingProfile(target.config);
    const country = gdeltCountry(
      target.region?.trim().toUpperCase() || profile.region,
    );
    const terms = rssKeywordsInput.safeParse(
      object(target.config).importantKeywords,
    ).data;
    if (!country || !countries.has(country) || !terms?.length || !target.period)
      return [];
    return [
      {
        ...target,
        country,
        period: target.period,
        match: routedMatcher(terms, profile),
      },
    ];
  });
  const updates: { target: ReportTarget; items: RoutedReportItem[] }[] = [];
  if (eligible.length) {
    const { retentionDays, timezone } = await rssSettings(db);
    const cutoff = rssRetentionStart(now, retentionDays, timezone);
    const byCountry = new Map<
      string,
      {
        target: ReportTarget;
        items: RoutedReportItem[];
        match: ReturnType<typeof routedMatcher>;
        previous: ReturnType<typeof rssSearchWindow>;
        current: ReturnType<typeof rssSearchWindow>;
        routed: ReturnType<typeof routedReportWindow>;
      }[]
    >();
    for (const target of eligible) {
      const dates = searchDatesSchema.safeParse(target.dateRange).data;
      if (target.period === "custom" && !dates) continue;
      const countriesTargets = byCountry.get(target.country) ?? [];
      countriesTargets.push({
        target,
        items: [],
        match: target.match,
        previous: rssSearchWindow(
          target.period,
          dates,
          target.generatedAt,
          timezone,
        ),
        current: rssSearchWindow(target.period, dates, now, timezone),
        routed: routedReportWindow(
          target.period,
          dates,
          target.generatedAt,
          now,
          timezone,
        ),
      });
      byCountry.set(target.country, countriesTargets);
    }
    const domains = [...countryByDomain].flatMap(([domain, country]) =>
      byCountry.has(country) ? [domain] : [],
    );
    if (domains.length) {
      let scanned = 0;
      for await (const { context, domain, ...row } of readCache(
        db,
        domains,
        cutoff,
        now,
      )) {
        if (++scanned % 32 === 0) await yieldToWorker();
        const country = countryByDomain.get(domain)!;
        for (const record of byCountry.get(country) ?? []) {
          const window =
            row.source === undefined
              ? record.routed
              : row.detectedAt > record.target.generatedAt
                ? record.current
                : record.previous;
          if (
            (window.gte && row.detectedAt < window.gte) ||
            (window.lt && row.detectedAt >= window.lt) ||
            row.detectedAt > window.lte
          )
            continue;
          const matches = record.match(
            context
              ? { ...row, snippet: row.snippet + " zzgrmfragmentzz " + context }
              : row,
          );
          if (matches.length) record.items.push({ ...row, country, matches });
        }
      }
    }
    for (const list of byCountry.values())
      for (const record of list) if (record.items.length) updates.push(record);
  }

  let stale = false;
  for (const { target, items } of updates) {
    const version = await readGlobalReport(db, target.profileId);
    if (!version || version.id !== target.id) {
      stale = true;
      continue;
    }
    if (!isRenderedReport(version.content)) continue;
    const merged = appendRoutedArticles(version.content, items, secret);
    const data =
      merged !== version.content ? augmentationData(version, merged) : null;
    const saved = await db.$transaction(
      async (tx) => {
        await profileLock(tx);
        await taskLock(tx);
        const profile = await tx.profile.findUnique({
          where: { id: target.profileId },
          select: { isActive: true, currentRevision: true, deletedAt: true },
        });
        if (!profile?.isActive || profile.deletedAt) return true;
        if (profile.currentRevision !== target.profileRevision) return false;
        return data
          ? commitAugmentation(tx, target.profileId, version, data)
          : (await latestGlobalReport(tx, target.profileId))?.id === version.id;
      },
      { timeout: 15_000 },
    );
    if (!saved) stale = true;
  }
  if (!stale) await db.reportCacheUpdate.deleteMany({ where: { OR: queued } });
  await db.reportCacheUpdate.updateMany({
    where: { domain: { in: queued.map(({ domain }) => domain) } },
    data: { queuedAt: now },
  });
}
