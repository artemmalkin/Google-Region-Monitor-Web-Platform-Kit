import { isGoogleNewsRssSearch } from "../../../../browser-extension/rss-url.mjs";
import { googleNewsFeedUrl, publisherLink } from "./google-news";
import type { FeedRequest } from "./network";
import { parseFeed } from "./parse";

const feedly = "https://feedly.com/v3/";
const jsonFeedVersion = "https://jsonfeed.org/version/1.1";

function belongsTo(address: unknown, domain: string) {
  return typeof address === "string" && publisherLink(address, domain);
}

export async function aggregatedFeed(
  domain: string,
  country: string,
  period: string,
  unavailable: string[],
  request: FeedRequest,
  signal: AbortSignal,
) {
  const google = await request(
    googleNewsFeedUrl(domain, country, period),
    AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
  ).catch(() => null);
  if (google?.status === 200 && isGoogleNewsRssSearch(new URL(google.url))) {
    const news = parseFeed(google.body, google.url, domain)?.items;
    if (news?.length) return news;
  }
  if (signal.aborted) return [];
  return feedlyArticles(
    domain,
    unavailable,
    request,
    AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  );
}

async function feedlyArticles(
  domain: string,
  unavailable: string[],
  request: FeedRequest,
  signal: AbortSignal,
) {
  async function get(path: string, params: Record<string, string>) {
    try {
      const response = await request(
        feedly + path + "?" + new URLSearchParams(params),
        signal,
      );
      if (response.status !== 200 || !response.url.startsWith(feedly))
        return null;
      return JSON.parse(response.body);
    } catch {
      return null;
    }
  }

  const search = await get("search/feeds", { query: domain, count: "8" });
  const discovered = Array.isArray(search?.results)
    ? search.results
        .slice(0, 8)
        .flatMap((row: { feedId?: string; website?: string }) =>
          typeof row?.feedId === "string" &&
          row.feedId.startsWith("feed/") &&
          (belongsTo(row.feedId.slice(5), domain) ||
            belongsTo(row.website, domain))
            ? [row.feedId]
            : [],
        )
    : [];
  const ids = [
    ...new Set([...unavailable.map((url) => "feed/" + url), ...discovered]),
  ].slice(0, 5);
  const articles = [];
  for (const streamId of ids) {
    if (signal.aborted) break;
    const stream = await get("streams/contents", { streamId, count: "100" });
    if (!Array.isArray(stream?.items)) continue;
    const items = stream.items.slice(0, 100).flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object") return [];
      const row = entry as {
        title?: string;
        originId?: string;
        alternate?: { href?: string }[];
        published?: number;
        crawled?: number;
        summary?: { content?: string };
      };
      const address = Array.isArray(row.alternate)
        ? row.alternate.find((link) => belongsTo(link?.href, domain))?.href
        : undefined;
      const url = address ?? row.originId;
      if (!belongsTo(url, domain)) return [];
      const date = new Date(row.published ?? row.crawled ?? NaN);
      return [
        {
          title: row.title,
          url,
          summary: row.summary?.content,
          date_published: Number.isFinite(+date)
            ? date.toISOString()
            : undefined,
        },
      ];
    });
    articles.push(
      ...(parseFeed(JSON.stringify({ version: jsonFeedVersion, items }), feedly)
        ?.items ?? []),
    );
  }
  return articles;
}
