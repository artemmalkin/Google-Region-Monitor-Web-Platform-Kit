import { load } from "cheerio";
import { z } from "zod";
import { containsSecret, directLink, gotoLink } from "./links";
import type { Operation } from "./plan";

const resultSchema = z.object({
  title: z.string(),
  snippet: z.string(),
  url: z.string().nullable(),
  redirect: z.string().nullable(),
  display: z.string(),
});
const pageSchema = z.object({
  page: z.number().int(),
  items: z.array(resultSchema),
  answer: z.string().optional(),
});
export const collectionResultSchema = z.object({
  pages: z.array(pageSchema),
  warnings: z.array(z.string()),
});
type Result = z.infer<typeof resultSchema>;
type Page = z.infer<typeof pageSchema>;
export type CollectionResult = z.infer<typeof collectionResultSchema>;

type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// eslint-disable-next-line no-control-regex -- Keep control characters out of report text.
const controlCharacters = /[\u0000-\u001f\u007f]+/g;

function text(value: unknown, limit: number, secret: string) {
  if (typeof value !== "string") return "";
  const safe = secret ? value.replaceAll(secret, "[скрыто]") : value;
  return safe
    .replace(controlCharacters, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

const directFields = [
  "url",
  "link",
  "href",
  "target_url",
  "targetUrl",
  "destination_url",
  "destinationUrl",
  "destination",
  "original_url",
  "originalUrl",
  "final_url",
  "finalUrl",
  "resolved_url",
  "resolvedUrl",
  "redirect_url",
  "redirectUrl",
  "landing_url",
  "landingUrl",
  "article_url",
  "articleUrl",
  "canonical_url",
  "canonicalUrl",
];

function result(item: JsonObject, base: string, secret: string): Result | null {
  let url: string | null = null;
  let redirect: string | null = null;
  for (const field of directFields) {
    const value = item[field];
    const nested = object(value);
    for (const candidate of typeof value === "string"
      ? [value]
      : [nested.url, nested.href, nested.uri, nested.value]) {
      if (typeof candidate !== "string") continue;
      const direct = directLink(candidate, base);
      const goto = gotoLink(candidate, base);
      if (direct && !containsSecret(direct.href, secret)) url ??= direct.href;
      if (goto && !containsSecret(goto.href, secret)) redirect ??= goto.href;
    }
  }
  if (!url && !redirect) return null;
  return {
    title:
      text(item.title || item.label || item.domain, 400, secret) ||
      "Без заголовка",
    snippet: text(item.description || item.snippet, 1800, secret),
    display: text(
      item.display_url ||
        item.displayUrl ||
        item.displayed_url ||
        item.breadcrumb ||
        item.domain,
      300,
      secret,
    ),
    url,
    redirect,
  };
}

function htmlPage(
  html: string,
  operation: Operation,
  page: number,
  secret: string,
): { page: Page } | { error: string } {
  const $ = load(html);
  $("script, style, svg, template, noscript, [hidden]").remove();
  const search = $("#rso, #search").first();
  const headings = (search.length ? search : $("body")).find("h3");
  const visible = $("body").text();
  const blocked =
    $(
      "form#captcha-form, form[action*='/sorry/index'], iframe[src*='recaptcha'], #recaptcha",
    ).length > 0 ||
    (!headings.length &&
      /unusual traffic from your computer network|our systems have detected unusual traffic|automated queries|перед тем как перейти к google/i.test(
        visible,
      ));
  const consent =
    !search.length &&
    /before you continue to google|прежде чем продолжить/i.test(visible);
  if (blocked || consent) return { error: "GOOGLE_BLOCKED" } as const;

  const items = headings
    .slice(0, 40)
    .toArray()
    .flatMap((element) => {
      const heading = $(element);
      const parent = heading.closest("a[href]");
      const anchor = parent.length ? parent : heading.find("a[href]").first();
      if (!anchor.length) return [];

      const block = heading
        .closest(".MjjYud, .g, [data-sokoban-container]")
        .first();
      const card = block.length ? block : heading.parent();
      const parsed = result(
        {
          url: anchor.attr("href"),
          target_url: anchor.attr("data-url"),
          destination_url:
            anchor.attr("data-dest-url") ?? anchor.attr("data-dest"),
          final_url:
            anchor.attr("data-target-url") ?? anchor.attr("data-lpage"),
          original_url:
            anchor.attr("data-original-url") ?? anchor.attr("data-href"),
          title: heading.text(),
          snippet: card
            .find(
              ".VwiC3b, .yXK7lf, .GI74Re, .ITZIwc, .IsZvec, [data-sncf], .aCOpRe",
            )
            .first()
            .text(),
          display_url: card.find("cite").first().text(),
        },
        operation.url,
        secret,
      );
      return parsed ? [parsed] : [];
    });
  if (
    !search.length &&
    !items.length &&
    !/did not match any documents|ничего не найдено/i.test(visible)
  )
    return { error: "UNRECOGNIZED_PAGE" } as const;
  return { page: { page, items } };
}

function position(item: JsonObject, first: number) {
  const at = Number(object(item.page_position).page);
  if (Number.isInteger(at) && at > 0) return at;
  const absolute = Number(item.position);
  return Number.isInteger(absolute) && absolute > 0
    ? Math.ceil(absolute / 10)
    : first;
}

export function parseProviderResult(
  operation: Operation,
  value: unknown,
  secret = "",
): CollectionResult {
  const payload = object(value);
  if (operation.source === "scrape") {
    const code = Number(payload.http_code);
    if ([403, 429].includes(code))
      return { pages: [], warnings: ["GOOGLE_BLOCKED"] };
    if (
      !["success", "warn"].includes(String(payload.status)) ||
      !Number.isInteger(code) ||
      code < 200 ||
      code >= 400 ||
      typeof payload.body !== "string" ||
      !payload.body.trim()
    )
      return { pages: [], warnings: ["TARGET_UNAVAILABLE"] };

    const parsed = htmlPage(
      payload.body,
      operation,
      operation.firstPage,
      secret,
    );
    return "error" in parsed
      ? { pages: [], warnings: [parsed.error] }
      : {
          pages: [parsed.page],
          warnings: payload.status === "warn" ? ["PROVIDER_WARNING"] : [],
        };
  }

  if (payload.status === "no_results")
    return {
      pages: Array.from(
        { length: operation.lastPage - operation.firstPage + 1 },
        (_, index) => ({ page: operation.firstPage + index, items: [] }),
      ),
      warnings: [],
    };
  if (payload.status !== "success")
    return { pages: [], warnings: ["PROVIDER_RESULT_ERROR"] };

  const pages = new Map<number, Page>();
  const warnings = new Set<string>();
  const pageFor = (page: number) => {
    const found = pages.get(page) ?? { page, items: [] };
    pages.set(page, found);
    return found;
  };
  const groups = object(payload.groups);
  if (operation.source !== "ai_mode") {
    const group = object(
      groups[operation.source === "web" ? "organic" : "news"],
    );
    if (
      Array.isArray(group.items) &&
      operation.firstPage === operation.lastPage
    )
      pageFor(operation.firstPage);

    for (const raw of array(group.items).slice(0, 400)) {
      const item = object(raw);
      const page = position(item, operation.firstPage);
      if (page < operation.firstPage || page > operation.lastPage) continue;
      const normalized = result(item, operation.url, secret);
      if (normalized) {
        const target = pageFor(page);
        if (target.items.length < 40) target.items.push(normalized);
      }
    }
  }

  if (operation.source === "ai_mode" || operation.withAi) {
    const overview = object(groups.ai_overview);
    const answer = text(overview.text, 12_000, secret);
    const citations = array(overview.sources)
      .slice(0, 30)
      .flatMap((source) => {
        const citation = result(object(source), operation.url, secret);
        return citation ? [citation] : [];
      });
    if (answer || citations.length) {
      const first = pageFor(operation.firstPage);
      if (answer) first.answer = answer;
      first.items.push(...citations);
    }
  }

  for (const [index, raw] of array(payload.html).slice(0, 10).entries()) {
    const item = object(raw);
    const page = Number(
      item.page ??
        item.page_num ??
        item.page_number ??
        operation.firstPage + index,
    );
    if (
      !Number.isInteger(page) ||
      page < operation.firstPage ||
      page > operation.lastPage
    )
      continue;

    const structure = pages.get(page);
    if (structure?.items.length) continue;
    const html =
      typeof raw === "string"
        ? raw
        : (item.html ?? item.body ?? item.content ?? item.raw);
    if (typeof html !== "string" || !html.trim()) continue;
    const parsed = htmlPage(html, operation, page, secret);
    if ("error" in parsed) warnings.add(parsed.error);
    else
      pages.set(page, {
        ...parsed.page,
        ...(structure?.answer && { answer: structure.answer }),
      });
  }

  if (pages.size !== operation.lastPage - operation.firstPage + 1)
    warnings.add("MISSING_PAGES");
  return {
    pages: [...pages.values()].sort((a, b) => a.page - b.page),
    warnings: [...warnings],
  };
}
