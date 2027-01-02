import { load, type Cheerio } from "cheerio";
import type { AnyNode } from "domhandler";
import { isGoogleNewsRssSearch } from "../../../../browser-extension/rss-url.mjs";
import { publicLink } from "../collection/links";
import { googleNewsArticle, publisherLink } from "./google-news";

export type RssItem = {
  title: string;
  description: string;
  url: string;
  publishedAt: Date | null;
};
export type ParsedFeed = { items: RssItem[]; next: string | null };

function field(value: unknown) {
  return typeof value === "string" ? value : "";
}
function plain(value: string, limit: number) {
  const $ = load(value.slice(0, 40_000), {}, false);
  $("script, style, template").remove();
  return $.root().text().replace(/\s+/gu, " ").trim().slice(0, limit);
}
export function feedAddress(value: string, base: string) {
  try {
    if (!value.trim()) return null;
    const link = publicLink(new URL(value.trim(), base).href);
    if (!link) return null;
    link.hash = "";
    return link.href;
  } catch {
    return null;
  }
}
function item(
  title: string,
  description: string,
  address: string,
  dates: string[],
  base: string,
): RssItem | null {
  const url = feedAddress(address, base);
  const cleanTitle = plain(title, 500);
  const publishedAt =
    dates
      .map((date) => new Date(date))
      .find((date) => Number.isFinite(date.getTime())) ?? null;
  return url && cleanTitle
    ? {
        title: cleanTitle,
        description: plain(description, 2500),
        url,
        publishedAt,
      }
    : null;
}

const local = (name: string) => name.split(":").at(-1)?.toLowerCase();
function children(node: Cheerio<AnyNode>, ...names: string[]) {
  return node
    .children()
    .filter((_, child) => names.includes(local(child.tagName) ?? ""));
}
function text(node: Cheerio<AnyNode>, ...names: string[]) {
  return (
    names
      .map((name) => children(node, name).first().text().trim())
      .find(Boolean) ?? ""
  );
}
function resolveBase(node: Cheerio<AnyNode>, base: string) {
  return feedAddress(node.attr("xml:base") ?? "", base) ?? base;
}

export function parseFeed(
  body: string,
  url: string,
  publisher?: string,
): ParsedFeed | null {
  const source = body.trim();
  const address = publisher && publicLink(url);
  const verifyPublisher = address && isGoogleNewsRssSearch(address);
  if (source.startsWith("{")) {
    if (verifyPublisher) return null;
    try {
      const json = JSON.parse(source);
      if (
        !/^https?:\/\/jsonfeed\.org\/version\/1(?:\.\d+)?$/.test(
          field(json?.version),
        ) ||
        !Array.isArray(json?.items)
      )
        return null;
      return {
        items: json.items.slice(0, 1000).flatMap((entry: unknown) => {
          if (!entry || typeof entry !== "object") return [];
          const {
            title,
            summary,
            url: address,
            external_url,
            content_text,
            content_html,
            date_published,
            date_modified,
          } = entry as Record<string, unknown>;
          const result = item(
            field(title) || field(summary || content_text),
            field(summary || content_text || content_html),
            field(address || external_url),
            [field(date_published), field(date_modified)],
            url,
          );
          return result ? [result] : [];
        }),
        next: feedAddress(field(json.next_url), url),
      };
    } catch {
      return null;
    }
  }
  if (/<!\s*(?:doctype|entity)\b/i.test(source)) return null;
  const $ = load(
    source,
    { xml: { xmlMode: true, decodeEntities: true } },
    false,
  );
  const root = $.root().children().first();
  const kind = local(root.get(0)?.tagName ?? "");
  const channel = children(root, "channel").first();
  if (kind !== "feed" && kind !== "rdf" && (kind !== "rss" || !channel.length))
    return null;
  const container = kind === "rss" ? channel : root;
  const rootBase = resolveBase(root, url);
  const base = kind === "rss" ? resolveBase(channel, rootBase) : rootBase;
  const items = children(container, "item", "entry").slice(0, 1000).toArray();
  const next = children(container, "link")
    .filter((_, node) => $(node).attr("rel")?.toLowerCase() === "next")
    .first();
  return {
    items: items.flatMap((node) => {
      const row = $(node);
      const rowBase = resolveBase(row, base);
      const links = children(row, "link");
      const alternate = links
        .filter((_, link) => {
          const rel = $(link).attr("rel")?.toLowerCase();
          return !rel || rel === "alternate";
        })
        .first();
      const guid = children(row, "guid").first();
      const href =
        alternate.attr("href") ||
        alternate.text().trim() ||
        (guid.attr("isPermaLink")?.toLowerCase() === "false"
          ? ""
          : guid.text().trim());
      const parsed = item(
        text(row, "title"),
        text(row, "summary", "description", "encoded", "content"),
        href,
        ["pubdate", "published", "issued", "date", "updated", "modified"].map(
          (name) => text(row, name),
        ),
        resolveBase(alternate, rowBase),
      );
      if (
        parsed &&
        publisher &&
        verifyPublisher &&
        !publisherLink(parsed.url, publisher) &&
        !(
          googleNewsArticle(parsed.url) &&
          publisherLink(
            children(row, "source").first().attr("url") ?? "",
            publisher,
          )
        )
      )
        return [];
      return parsed ? [parsed] : [];
    }),
    next: feedAddress(next.attr("href") ?? "", resolveBase(next, base)),
  };
}

export function linkedFeeds(body: string, url: string, linkHeader: string) {
  const $ = load(body);
  const base =
    feedAddress($("base[href]").first().attr("href") ?? "", url) ?? url;
  const type =
    /(?:application|text)\/(?:rss|atom|rdf)\+xml|application\/feed\+json/i;
  const candidates: string[] = [];
  for (const match of linkHeader.matchAll(/<([^>]+)>\s*((?:;[^,]+)*)/g)) {
    if (/\brel\s*=\s*["']?alternate\b/i.test(match[2]) && type.test(match[2]))
      candidates.push(match[1]);
  }
  for (const element of $("link[href], a[href]").toArray()) {
    const node = $(element);
    const href = node.attr("href") ?? "";
    if (
      type.test(node.attr("type") ?? "") ||
      (element.tagName === "a" &&
        (/\b(?:rss|atom)\b/i.test(node.text().slice(0, 100)) ||
          /\/(?:rss|rss2|atom|feed)(?:\/|\.|\?|$)/i.test(href)))
    )
      candidates.push(href);
  }
  return [
    ...new Set(
      candidates.flatMap((candidate) => feedAddress(candidate, base) ?? []),
    ),
  ].slice(0, 12);
}
