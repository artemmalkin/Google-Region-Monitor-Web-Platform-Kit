import type { PrismaClient } from "@prisma/client";
import type { ReportCollectionRequest } from "../collection/plan";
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
  queryIndexes: number[];
};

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
  if (!settings.enabled && !readWhilePaused) return [];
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
  const where = {
    feed: { enabled: true, source: { kind: "media", country } },
    publishedAt: {
      ...window,
      gte: window.gte && window.gte > retained ? window.gte : retained,
    },
  };
  const queries = [
    ...config.queries.map(({ text }) => text),
    ...(config.rssKeywords ?? []),
  ].map((text) => compileRssQuery(text, config));
  const results: { item: RssReportItem; score: number }[] = [];
  let cursor: { domain: string; key: string } | undefined;
  for (;;) {
    const page = await db.rssArticle.findMany({
      where,
      take: 500,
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
    });
    for (const { title, description, url, publishedAt } of page) {
      const article = { title, description, url, publishedAt };
      const searchable = articleSearchText(article, config);
      const queryIndexes: number[] = [];
      let score = 0;
      for (const [index, match] of queries.entries()) {
        const relevance = match(searchable);
        if (relevance > 0) {
          queryIndexes.push(index);
          score = Math.max(score, relevance);
        }
      }
      if (queryIndexes.length)
        results.push({ item: { ...article, country, queryIndexes }, score });
    }
    const last = page.at(-1);
    if (!last || page.length < 500)
      return results.sort((a, b) => b.score - a.score).map(({ item }) => item);
    cursor = { domain: last.domain, key: last.key };
  }
}
