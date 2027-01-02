import type { PrismaClient } from "@prisma/client";
import { setImmediate as yieldToWorker } from "node:timers/promises";
import type { ReportCollectionRequest } from "../collection/plan";
import { gdeltCountry } from "./countries";
import { googleNewsArticle } from "./google-news";
import { articleSearchText } from "./keywords";
import { compileRssQuery } from "./query";
import {
  defaultRssSettings,
  rssRetentionStart,
  rssSearchWindow,
  rssSettingsId,
} from "./settings";

export type RssReportItem = {
  title: string;
  description: string;
  url: string;
  publishedAt: Date;
  country: string;
  publisherDomain?: string;
  queryIndexes: number[];
  source?: "gdelt";
};

type CachedArticle = Pick<RssReportItem, "title" | "description" | "url"> & {
  domain: string;
  key: string;
};
const cachePageSize = 100;

async function* cachedPages<T extends CachedArticle>(
  read: (cursor: { domain: string; key: string } | undefined) => Promise<T[]>,
) {
  let cursor: { domain: string; key: string } | undefined;
  for (;;) {
    const page = await read(cursor);
    for (const [index, article] of page.entries()) {
      if (index > 0 && index % 32 === 0) await yieldToWorker();
      yield article;
    }
    const last = page.at(-1);
    if (!last || page.length < cachePageSize) return;
    cursor = { domain: last.domain, key: last.key };
  }
}

export async function collectRssReportItems(
  db: PrismaClient,
  config: ReportCollectionRequest,
  now: Date,
  readWhilePaused = false,
): Promise<RssReportItem[]> {
  const country = config.region.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return [];
  const settings =
    (await db.rssSettings.findUnique({ where: { id: rssSettingsId } })) ??
    defaultRssSettings;
  const window = rssSearchWindow(
    config.period,
    config.dateRange,
    now,
    settings.timezone,
  );
  const retained = rssRetentionStart(
    now,
    settings.retentionDays,
    settings.timezone,
  );
  const dates = {
    ...window,
    gte: window.gte && window.gte > retained ? window.gte : retained,
  };
  const queries = [
    ...config.queries.map(({ text }) => text),
    ...(config.rssKeywords ?? []),
  ].map((text) => compileRssQuery(text, config));
  const results: { item: RssReportItem; score: number }[] = [];
  function add(
    row: CachedArticle,
    publishedAt: Date,
    rules: typeof queries,
    source?: RssReportItem["source"],
    context?: string,
  ) {
    const { title, description, url } = row;
    const publisherDomain =
      !source && googleNewsArticle(url) ? row.domain : undefined;
    const searchable = articleSearchText(
      {
        title,
        description: context
          ? description + " zzgrmfragmentzz " + context
          : description,
        url,
        publisherDomain,
      },
      config,
    );
    let score = 0;
    const queryIndexes: number[] = [];
    for (const [index, match] of rules.entries()) {
      const relevance = match(searchable);
      if (relevance > 0) {
        queryIndexes.push(index);
        score = Math.max(score, relevance);
      }
    }
    if (queryIndexes.length)
      results.push({
        item: {
          title,
          description,
          url,
          publishedAt,
          country,
          ...(publisherDomain && { publisherDomain }),
          queryIndexes,
          ...(source && { source }),
        },
        score,
      });
  }
  if (settings.enabled || readWhilePaused) {
    for await (const row of cachedPages((cursor) =>
      db.rssArticle.findMany({
        where: {
          feed: { enabled: true, source: { kind: "media", country } },
          publishedAt: dates,
        },
        take: cachePageSize,
        ...(cursor && { skip: 1, cursor: { domain_key: cursor } }),
        orderBy: [{ publishedAt: "desc" }, { domain: "asc" }, { key: "asc" }],
        select: {
          domain: true,
          key: true,
          url: true,
          title: true,
          description: true,
          publishedAt: true,
        },
      }),
    ))
      add(row, row.publishedAt, queries);
  }
  if (settings.gdeltEnabled || readWhilePaused) {
    const rules = [
      ...queries,
      ...(config.gdeltKeywords ?? []).map((text) =>
        compileRssQuery(text, config),
      ),
    ];
    const canonical = gdeltCountry(country);
    const countries = [
      ...new Set([country, canonical, ...(canonical === "GB" ? ["UK"] : [])]),
    ];
    for await (const row of cachedPages((cursor) =>
      db.gdeltArticle.findMany({
        where: {
          source: { kind: "media", country: { in: countries } },
          detectedAt: dates,
        },
        take: cachePageSize,
        ...(cursor && { skip: 1, cursor: { domain_key: cursor } }),
        orderBy: [{ detectedAt: "desc" }, { domain: "asc" }, { key: "asc" }],
        select: {
          domain: true,
          key: true,
          url: true,
          title: true,
          description: true,
          context: true,
          detectedAt: true,
        },
      }),
    ))
      add(row, row.detectedAt, rules, "gdelt", row.context);
  }
  return results.sort((a, b) => b.score - a.score).map(({ item }) => item);
}
