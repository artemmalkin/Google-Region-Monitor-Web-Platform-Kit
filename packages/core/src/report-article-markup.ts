export const reportArticleList = { "data-grm-articles": "1" } as const;
export const reportArticleClass = "report-article result";
export const reportArticleLink = {
  "data-grm-field": "url",
  "data-report-result-link": "true",
} as const;
export const reportArticleSnippet = {
  "data-grm-field": "snippet",
  "data-report-result-snippet": "true",
} as const;

export function reportArticleAttributes(
  entry: {
    url: string | null;
    publishedAt?: string;
    media?: { kind: string; country: string | null };
  },
  target: URL | null | undefined,
  position: number,
) {
  return {
    "data-grm-article": "",
    "data-report-result-card": "true",
    "data-report-result-date": entry.publishedAt,
    "data-grm-position": position,
    "data-grm-link-state": !target
      ? "unavailable"
      : entry.url
        ? "direct"
        : "goto",
    "data-grm-domain": entry.url && target ? target.hostname : undefined,
    "data-grm-media-kind": entry.media?.kind,
    "data-grm-country":
      entry.media?.kind === "social"
        ? undefined
        : (entry.media?.country ?? undefined),
  } as const;
}

export function reportOriginAttributes(origin: {
  source: string;
  queryIndex: number;
  page: number;
}) {
  return {
    "data-grm-source": origin.source,
    "data-grm-query-index": origin.queryIndex,
    "data-grm-page": origin.source === "rss" ? undefined : origin.page,
  } as const;
}
