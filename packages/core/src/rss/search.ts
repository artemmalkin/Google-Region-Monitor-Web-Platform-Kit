import type { PrismaClient } from "@prisma/client";
import type { CollectionRequest } from "../collection/plan";
import {
  defaultRssSettings,
  rssRetentionStart,
  rssSearchWindow,
  rssSettingsId,
} from "./settings";

const segmenter = new Intl.Segmenter("und", { granularity: "word" });
function words(value: string) {
  const normalized = value.normalize("NFC").toLowerCase();
  return [...segmenter.segment(normalized)]
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment);
}

type SearchText = { title: string; all: string; host: string };
type Rule = (text: SearchText) => boolean;

function term(value: string): Rule | undefined {
  const excluded = value.startsWith("-");
  const raw = excluded ? value.slice(1) : value;
  const operator = raw.match(/^([a-z]+):(.+)$/is);
  let check: Rule;
  if (operator?.[1].toLowerCase() === "site") {
    const host = operator[2]
      .replace(/^"|"$/g, "")
      .replace(/^https?:\/\//i, "")
      .replace(/^\*?\./, "")
      .split(/[/:?#]/)[0]
      .toLowerCase();
    if (!host) return undefined;
    check = (text) => text.host === host || text.host.endsWith("." + host);
  } else {
    const scope = operator?.[1].toLowerCase();
    if (
      scope &&
      !["intitle", "allintitle", "intext", "allintext"].includes(scope)
    )
      return undefined;
    const keywords = words(operator?.[2] ?? raw);
    if (!keywords.length) return undefined;
    const column = scope?.endsWith("title") ? "title" : "all";
    const phrases = raw.includes('"') ? [keywords.join(" ")] : keywords;
    check = (text) =>
      phrases.every((phrase) => text[column].includes(" " + phrase + " "));
  }
  return excluded ? (text) => !check(text) : check;
}

export function rssQuery(query: string) {
  const tokens = query.match(/-?(?:[a-z]+:)?"[^"]*"|[^\s()"|]+|[()|]/giu) ?? [];
  let offset = 0;
  let keywords = 0;
  function alternatives(depth: number): Rule | undefined {
    const groups: Rule[][] = [[]];
    while (offset < tokens.length) {
      const token = tokens[offset++];
      if (token === ")" && depth) break;
      if (token === "OR" || token === "|") {
        groups.push([]);
        continue;
      }
      if (token === "AND" || token === ")") continue;
      if (token === "(" && depth >= 20) continue;
      const rule = token === "(" ? alternatives(depth + 1) : term(token);
      if (rule) {
        if (token !== "(" && !token.startsWith("-") && !/^site:/i.test(token))
          keywords++;
        groups.at(-1)?.push(rule);
      }
    }
    const valid = groups.filter((group) => group.length > 0);
    return valid.length
      ? (text) => valid.some((group) => group.every((rule) => rule(text)))
      : undefined;
  }
  const match = alternatives(0);
  return match && keywords ? match : () => false;
}

export function articleSearchText(article: {
  title: string;
  description: string;
  url: string;
}): SearchText {
  const title = " " + words(article.title).join(" ") + " ";
  return {
    title,
    all: title + "| " + words(article.description).join(" ") + " ",
    host: new URL(article.url).hostname.replace(/\.$/, ""),
  };
}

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
  config: CollectionRequest,
  now: Date,
): Promise<RssReportItem[]> {
  const country = config.region.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return [];
  const settings =
    (await db.rssSettings.findUnique({ where: { id: rssSettingsId } })) ??
    defaultRssSettings;
  if (!settings.enabled) return [];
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
  const queries = config.queries.map(({ text }) => rssQuery(text));
  const results: RssReportItem[] = [];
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
      const searchable = articleSearchText(article);
      const queryIndexes = queries.flatMap((match, index) =>
        match(searchable) ? [index] : [],
      );
      if (queryIndexes.length)
        results.push({ ...article, country, queryIndexes });
    }
    const last = page.at(-1);
    if (!last || page.length < 500) return results;
    cursor = { domain: last.domain, key: last.key };
  }
}
