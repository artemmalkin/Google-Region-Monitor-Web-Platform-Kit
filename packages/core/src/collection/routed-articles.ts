import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { gdeltCountry } from "../rss/countries";
import { articleSearchText, type KeywordOptions } from "../rss/keywords";
import { compileRssQuery } from "../rss/query";
import { rssSettings } from "../rss/refresh";
import { rssRetentionStart, rssSearchWindow } from "../rss/settings";
import { publicLink } from "./links";
import type { CollectionRequest } from "./plan";
import type { RoutedReportItem } from "./report";
import { object } from "./results";

const strings = z.array(z.string());
const keywords = (value: unknown) => strings.safeParse(value).data ?? [];

export function routingProfile(value: unknown) {
  const profile = object(value);
  return {
    region:
      typeof profile.region === "string"
        ? profile.region.trim().toUpperCase()
        : "",
    interfaceLang:
      typeof profile.interfaceLang === "string" ? profile.interfaceLang : "",
    resultLangs:
      typeof profile.resultLangs === "string"
        ? profile.resultLangs
        : keywords(profile.resultLangs),
    terms: [
      ...keywords(profile.queries),
      ...(Array.isArray(profile.queryGroups)
        ? profile.queryGroups.flatMap((group) =>
            keywords(object(group).queries),
          )
        : []),
      ...keywords(profile.rssKeywords),
      ...keywords(profile.importantKeywords),
    ],
  };
}

export function routedMatcher(terms: string[], options: KeywordOptions) {
  const rules = [
    ...new Set(terms.map((text) => text.trim()).filter(Boolean)),
  ].map((text) => ({ text, match: compileRssQuery(text, options) }));
  return (article: {
    title: string;
    snippet: string;
    url: string;
    publisherDomain?: string;
  }) => {
    if (!rules.length || !publicLink(article.url)) return [];
    const searchable = articleSearchText(
      { ...article, description: article.snippet },
      options,
    );
    return rules
      .filter(({ match }) => match(searchable) > 0)
      .map(({ text }) => text);
  };
}

export async function collectRoutedArticles(
  db: Prisma.TransactionClient,
  config: CollectionRequest,
  now: Date,
  globalProfile?: unknown,
): Promise<RoutedReportItem[]> {
  const country = config.region.trim().toUpperCase();
  const canonical = gdeltCountry(country);
  if (!canonical) return [];
  const countries = [
    ...new Set([country, canonical, ...(canonical === "GB" ? ["UK"] : [])]),
  ];
  const settings = await rssSettings(db);
  const window = rssSearchWindow(
    config.period,
    config.dateRange,
    now,
    settings.timezone,
  );
  const cutoff = rssRetentionStart(
    now,
    settings.retentionDays,
    settings.timezone,
  );
  const detectedAt = {
    ...window,
    gte: window.gte && window.gte > cutoff ? window.gte : cutoff,
  };
  const profile = routingProfile(globalProfile);
  const match = routedMatcher(
    [...config.queries.map(({ text }) => text), ...profile.terms],
    config,
  );
  const items: RoutedReportItem[] = [];
  let cursor: { domain: string; key: string } | undefined;
  for (;;) {
    const rows = await db.routedArticle.findMany({
      where: {
        source: { kind: "media", country: { in: countries } },
        detectedAt,
      },
      orderBy: [{ detectedAt: "desc" }, { domain: "asc" }, { key: "asc" }],
      take: 500,
      ...(cursor && { skip: 1, cursor: { domain_key: cursor } }),
    });
    for (const row of rows) {
      const matches = match(row);
      if (matches.length) items.push({ ...row, country, matches });
    }
    const last = rows.at(-1);
    if (!last || rows.length < 500) return items;
    cursor = { domain: last.domain, key: last.key };
  }
}
