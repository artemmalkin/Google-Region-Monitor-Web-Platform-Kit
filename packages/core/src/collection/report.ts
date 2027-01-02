import { manualSearchUrls } from "../search-url";
import { domainToASCII } from "node:url";
import { containsSecret, gotoLink, publicLink } from "./links";
import {
  resultLanguageFilter,
  type CollectionRequest,
  type Operation,
  type ReportCollectionRequest,
} from "./plan";
import { visitKey } from "../report-visits";
import type { CollectionResult } from "./results";
import type { RssReportItem } from "../rss/search";
import {
  defaultImportantKeywordColor,
  importantKeywordStyle,
  markedParts,
  type TextMark,
} from "../text-marks";
import { rankReportEntries, reportKeywordMarks } from "./report-keywords";
import type { MediaResult } from "../media-regionality";
import {
  reportArticleAttributes,
  reportArticleClass,
  reportArticleLink,
  reportArticleList,
  reportArticleSnippet,
  reportOriginAttributes,
} from "../report-article-markup";

type Collected = {
  operation: Operation;
  result: CollectionResult | null;
  errorCode: string | null;
};
type Source = {
  source: Operation["source"] | "rss" | "gdelt" | "saved" | "routed";
  queryIndex: number;
  page: number;
  supplemental?: true;
};
type Entry = {
  title: string;
  snippet: string;
  url: string | null;
  display: string;
  publisherDomain?: string;
  redirectUrl?: string;
  visitAlias?: string;
  publishedAt?: string;
  detectedAt?: string;
  media?: MediaResult;
  sources: Source[];
};
export type SavedReportItem = Omit<Entry, "sources"> & {
  queryIndexes: number[];
};
type DomainLists = Pick<
  CollectionRequest,
  "allowedDomains" | "excludedDomains"
>;
type FilterReason = "EXCLUDED_DOMAIN" | "NOT_ALLOWED_DOMAIN";
type DebugLink = Source & {
  title: string;
  url: string | null;
  redirectUrl?: string;
  filterReason: FilterReason | null;
  publisherDomain?: string;
};
type CompiledContent = ReturnType<typeof compileReport>["content"];
export type Compilation = Omit<
  CompiledContent,
  "debugLinks" | "queries" | "summary"
> & {
  debugLinks?: DebugLink[];
  finalizationNotice?: string;
  queries: (
    | CompiledContent["queries"][number]
    | { text: string; groupId: null; routedOnly: true }
    | { text: string; groupId: null; cacheOnly: true }
  )[];
  summary: CompiledContent["summary"] & {
    routedLinks?: number;
    supplementalLinks?: number;
  };
};
export type RoutedReportItem = {
  title: string;
  snippet: string;
  url: string;
  detectedAt: Date;
  country: string;
  publisherDomain?: string;
  matches: string[];
  source?: "rss" | "gdelt";
};
const sources: Record<Source["source"], string> = {
  web: "Google Search API · Web",
  news: "Google Search API · News",
  ai_mode: "Google Search API · AI Mode",
  scrape: "2Captcha Scrape",
  rss: "RSS",
  gdelt: "GDELT Web NGrams",
  saved: "Сохранённые отчёты",
  routed: "Из другого отчёта",
};

const messages: Record<string, string> = {
  GOOGLE_BLOCKED: "Google ограничил выдачу или запросил подтверждение.",
  TARGET_UNAVAILABLE: "Поисковая страница недоступна.",
  UNRECOGNIZED_PAGE: "Формат поисковой страницы не распознан.",
  PROVIDER_WARNING: "Провайдер вернул предупреждение.",
  PROVIDER_RESULT_ERROR: "Провайдер завершил запрос с ошибкой.",
  PROVIDER_OVERLOADED: "Провайдер временно не принимает новые задания.",
  PROVIDER_AUTH_OR_BALANCE:
    "Провайдер отклонил запрос из-за доступа или баланса.",
  PROVIDER_REJECTED: "Провайдер отклонил параметры запроса.",
  PROVIDER_OUTCOME_UNKNOWN: "2Captcha не подтвердила приём задания.",
  PROVIDER_POLL_TIMEOUT:
    "2Captcha не вернула результат за время ожидания. Идентификатор задания сохранён для сверки.",
  MISSING_PAGES: "Часть запрошенных страниц отсутствует.",
  RESULT_EXPIRED: "Срок хранения результата у провайдера истёк.",
  INVALID_PROVIDER_REFERENCE: "Некорректный идентификатор задачи провайдера.",
  GOOGLE_BLOCKED_SKIP:
    "Оставшиеся страницы Scrape пропущены после ограничения Google.",
};

function domainRule(input: string) {
  const clean = input.trim().toLowerCase().replace(/^\*\./, ".");
  try {
    const host = clean.includes("://")
      ? new URL(clean).hostname
      : clean.split(/[/:]/)[0];
    const value = domainToASCII(host.replace(/^\./, "").replace(/\.$/, ""));
    return (value.includes(".") || clean.startsWith(".")) &&
      /^[a-z0-9.-]+$/.test(value)
      ? value
      : "";
  } catch {
    return "";
  }
}

function matches(host: string, rules: string[]) {
  return rules.some((rule) => host === rule || host.endsWith("." + rule));
}

export function domainFilter(config: DomainLists) {
  const exclude = config.excludedDomains.map(domainRule).filter(Boolean);
  const allow = config.allowedDomains.map(domainRule).filter(Boolean);
  const requiresAllowedDomain = config.allowedDomains.some((value) =>
    value.trim(),
  );
  return (host: string, hasDestination = true): FilterReason | null => {
    if (matches(host, exclude)) return "EXCLUDED_DOMAIN";
    if (requiresAllowedDomain && (!hasDestination || !matches(host, allow)))
      return "NOT_ALLOWED_DOMAIN";
    return null;
  };
}

function addEntry(entries: Map<string, Entry>, entry: Entry, fallback: string) {
  const key = entry.url ?? entry.redirectUrl ?? fallback;
  const existing = entries.get(key);
  if (!existing) {
    entries.set(key, entry);
    return;
  }
  existing.visitAlias ??= entry.visitAlias;
  existing.publisherDomain ??= entry.publisherDomain;
  existing.publishedAt ??= entry.publishedAt;
  existing.detectedAt ??= entry.detectedAt;
  existing.media ??= entry.media;
  for (const origin of entry.sources) {
    if (
      !existing.sources.some(
        ({ queryIndex, source, page, supplemental }) =>
          queryIndex === origin.queryIndex &&
          source === origin.source &&
          page === origin.page &&
          supplemental === origin.supplemental,
      )
    )
      existing.sources.push(origin);
  }
}

export function compileReport(
  profileName: string,
  config: ReportCollectionRequest,
  operations: Collected[],
  generatedAt: Date,
  secret = "",
  rss: RssReportItem[] = [],
  saved?: SavedReportItem[],
) {
  const filter = domainFilter(config);
  const resolved = new Map<string, string | null>();
  for (const { result } of operations) {
    for (const { items } of result?.pages ?? []) {
      for (const item of items) {
        if (!item.redirect || containsSecret(item.redirect, secret)) continue;
        if (item.url && !containsSecret(item.url, secret))
          resolved.set(item.redirect, item.url);
      }
    }
  }

  const entries = new Map<string, Entry>();
  const debugLinks: DebugLink[] = [];
  const pages = [];
  const diagnostics = [];
  const answers: {
    queryIndex: number;
    source: Operation["source"];
    text: string;
  }[] = [];
  let filtered = 0;
  for (const row of operations) {
    const { queryIndex, source, firstPage, lastPage } = row.operation;
    const warnings = new Set(row.result?.warnings ?? []);
    if (row.errorCode) warnings.add(row.errorCode);
    for (const warning of warnings)
      diagnostics.push({
        queryIndex,
        source,
        firstPage,
        lastPage,
        code: warning,
        message: messages[warning] ?? "Сбор завершён с предупреждением.",
      });

    for (const page of row.result?.pages ?? []) {
      pages.push({
        queryIndex,
        source,
        page: page.page,
        count: page.items.length,
      });
      if (page.answer) answers.push({ queryIndex, source, text: page.answer });
      for (const [index, item] of page.items.entries()) {
        const candidate =
          item.url ?? (item.redirect ? resolved.get(item.redirect) : null);
        const destination =
          candidate && !containsSecret(candidate, secret)
            ? publicLink(candidate)
            : null;
        const wrapper =
          item.redirect && !containsSecret(item.redirect, secret)
            ? gotoLink(item.redirect, "https://www.google.com")
            : null;
        const encodedTarget = wrapper?.searchParams.get("url") ?? "";
        const wrappedTarget = publicLink(encodedTarget);
        const safeWrapper =
          wrapper &&
          (wrappedTarget || /^[A-Za-z0-9._~+%/=-]+$/.test(encodedTarget))
            ? wrapper.href
            : null;
        const host =
          (destination ?? wrappedTarget)?.hostname.replace(/\.$/, "") ||
          domainRule(item.display.split(/\s+[›»|]/)[0]);
        const scope = { queryIndex, source, page: page.page };
        const filterReason =
          destination || !safeWrapper
            ? filter(host, Boolean(destination))
            : null;
        debugLinks.push({
          ...scope,
          title: item.title,
          url: destination?.href ?? null,
          ...(safeWrapper && { redirectUrl: safeWrapper }),
          filterReason,
        });
        if (filterReason) {
          filtered++;
          continue;
        }
        addEntry(
          entries,
          {
            title: item.title,
            snippet: item.snippet,
            url: destination?.href ?? null,
            display: destination?.hostname ?? item.display,
            ...(safeWrapper && !destination && { redirectUrl: safeWrapper }),
            ...(safeWrapper &&
              destination && {
                visitAlias: visitKey(safeWrapper) ?? undefined,
              }),
            sources: [scope],
          },
          JSON.stringify([scope, index]),
        );
      }
    }
  }

  for (const { queryIndexes, ...article } of saved ?? []) {
    const url = article.url ?? article.redirectUrl;
    if (!url || containsSecret(url, secret)) continue;
    const filterReason = article.url
      ? filter(
          article.publisherDomain ??
            new URL(article.url).hostname.replace(/\.$/, ""),
        )
      : null;
    const scopes: Source[] = queryIndexes.map((queryIndex) => ({
      source: "saved",
      page: 0,
      queryIndex,
    }));
    debugLinks.push(
      ...scopes.map((scope) => ({
        ...scope,
        title: article.title,
        url: article.url,
        ...(article.redirectUrl && { redirectUrl: article.redirectUrl }),
        ...(article.publisherDomain && {
          publisherDomain: article.publisherDomain,
        }),
        filterReason,
      })),
    );
    if (filterReason) {
      filtered += scopes.length;
      continue;
    }
    addEntry(entries, { ...article, sources: scopes }, url);
  }

  for (const article of rss) {
    const destination = containsSecret(article.url, secret)
      ? null
      : publicLink(article.url);
    if (!destination) continue;
    const publisherDomain = article.publisherDomain;
    const filterReason = filter(
      publisherDomain ?? destination.hostname.replace(/\.$/, ""),
    );
    const scopes: Source[] = article.queryIndexes.map((queryIndex) => ({
      source: article.source ?? "rss",
      page: 0,
      queryIndex,
    }));
    debugLinks.push(
      ...scopes.map((scope) => ({
        ...scope,
        title: article.title,
        url: destination.href,
        ...(publisherDomain && { publisherDomain }),
        filterReason,
      })),
    );
    if (filterReason) {
      filtered += scopes.length;
      continue;
    }
    addEntry(
      entries,
      {
        title: article.title,
        snippet: article.description,
        url: destination.href,
        display: destination.hostname,
        ...(publisherDomain && { publisherDomain }),
        ...(article.source === "gdelt"
          ? { detectedAt: article.publishedAt.toISOString() }
          : { publishedAt: article.publishedAt.toISOString() }),
        media: { country: article.country, kind: "media" },
        sources: scopes,
      },
      destination.href,
    );
  }
  const rssLinks = rss.length
    ? [...entries.values()].filter((entry) =>
        entry.sources.some(({ source }) => source === "rss"),
      ).length
    : 0;
  const summary = {
    ...((rssLinks || saved) && { rssLinks }),
    ...(rss.some(({ source }) => source === "gdelt") && {
      gdeltLinks: [...entries.values()].filter((entry) =>
        entry.sources.some(({ source }) => source === "gdelt"),
      ).length,
    }),
    ...(saved && {
      savedLinks: [...entries.values()].filter((entry) =>
        entry.sources.some(({ source }) => source === "saved"),
      ).length,
    }),
    requests: operations.length,
    pages: pages.length,
    expectedPages: operations.reduce(
      (sum, { operation }) =>
        sum + operation.lastPage - operation.firstPage + 1,
      0,
    ),
    links: entries.size,
    filtered,
    unresolved: [...entries.values()].filter((entry) => entry.redirectUrl)
      .length,
    diagnostics: diagnostics.length,
  };
  const clean = (value: string) =>
    secret ? value.replaceAll(secret, "[скрыто]") : value;
  const cleanName = clean(profileName).slice(0, 100);
  const cleanQueries = config.queries.map(({ text, groupId }) => ({
    text: secret ? text.replaceAll(secret, "[скрыто]") : text,
    url: manualSearchUrls(clean(text), {
      ...config,
      region: clean(config.region),
      interfaceLang: clean(config.interfaceLang),
      allowedDomains: config.allowedDomains.map(clean),
      excludedDomains: config.excludedDomains.map(clean),
    })[0].url,
    groupId:
      secret && groupId ? groupId.replaceAll(secret, "[скрыто]") : groupId,
  }));
  const importantKeywords = config.importantKeywords?.map(clean);
  const content = {
    profileName: cleanName,
    ...(importantKeywords?.length && { importantKeywords }),
    generatedAt: generatedAt.toISOString(),
    mode: saved ? ("internal" as const) : config.mode,
    period: config.period,
    ...(config.dateRange && { dateRange: config.dateRange }),
    options: {
      interfaceLang: clean(config.interfaceLang),
      region: clean(config.region),
      resultLanguageFilter: resultLanguageFilter(config.resultLangs),
      pagesPerQuery: config.maxPages,
      searchType: config.searchType,
      withAi: config.withAi,
      allowedDomains: config.allowedDomains.map(clean),
      excludedDomains: config.excludedDomains.map(clean),
    },
    summary,
    queries: [
      ...cleanQueries,
      ...(config.rssKeywords ?? []).map((text) => ({
        text: clean(text),
        groupId: null,
        rssOnly: true as const,
      })),
      ...(rss.some(({ source }) => source === "gdelt")
        ? (config.gdeltKeywords ?? [])
        : []
      ).map((text) => ({
        text: clean(text),
        groupId: null,
        gdeltOnly: true as const,
      })),
    ],
    pages,
    diagnostics,
    answers,
    entries: rankReportEntries(
      [...entries.values()],
      importantKeywords,
      config,
    ),
    debugLinks,
  };
  return { summary, content };
}

export function appendRoutedArticles(
  report: Compilation,
  articles: RoutedReportItem[],
  secret = "",
): Compilation {
  if (!articles.length) return report;
  const filter = domainFilter(report.options);
  const entries = new Map<string, Entry>();
  report.entries.forEach((entry, index) => {
    addEntry(entries, { ...entry, sources: [...entry.sources] }, String(index));
  });
  const queries = [...report.queries];
  const byQuery = new Map(
    queries.map(({ text }, index) => [text.trim(), index]),
  );
  const debugLinks = report.debugLinks && [...report.debugLinks];
  let changed = false;
  for (const article of articles) {
    const url = containsSecret(article.url, secret)
      ? null
      : publicLink(article.url);
    const publisherDomain = article.publisherDomain;
    if (!url || filter(publisherDomain ?? url.hostname.replace(/\.$/, "")))
      continue;
    const previous = entries.get(url.href);
    const source = article.source ?? "routed";
    const origins: Source[] = [];
    for (const term of article.matches) {
      const text = secret ? term.replaceAll(secret, "[скрыто]") : term;
      let index = byQuery.get(text.trim());
      if (index === undefined) {
        index = queries.length;
        byQuery.set(text.trim(), index);
        queries.push(
          source === "routed"
            ? { text, groupId: null, routedOnly: true }
            : { text, groupId: null, cacheOnly: true },
        );
      }
      if (
        previous?.sources.some(
          (existing) =>
            existing.source === source && existing.queryIndex === index,
        )
      )
        continue;
      const origin: Source = { source, queryIndex: index, page: 0 };
      origins.push(origin);
      debugLinks?.push({
        ...origin,
        url: url.href,
        title: article.title,
        ...(publisherDomain && { publisherDomain }),
        filterReason: null,
      });
    }
    if (!origins.length) continue;
    changed = true;
    addEntry(
      entries,
      {
        url: url.href,
        display: url.hostname,
        ...(publisherDomain && { publisherDomain }),
        title: article.title,
        snippet: article.snippet,
        ...(source === "rss"
          ? { publishedAt: article.detectedAt.toISOString() }
          : { detectedAt: article.detectedAt.toISOString() }),
        media: { country: article.country, kind: "media" },
        sources: origins,
      },
      url.href,
    );
  }
  if (!changed) return report;
  const rows = [...entries.values()];
  return {
    ...report,
    queries,
    ...(debugLinks && { debugLinks }),
    entries: rankReportEntries(rows, report.importantKeywords, {
      ...report.options,
      resultLangs: report.options.resultLanguageFilter,
    }),
    summary: augmentedSummary(report.summary, rows),
  };
}

function augmentedSummary(summary: Compilation["summary"], entries: Entry[]) {
  const count = (type: Source["source"]) =>
    entries.filter(({ sources }) =>
      sources.some(({ source }) => source === type),
    ).length;
  const rssLinks = count("rss");
  const gdeltLinks = count("gdelt");
  const routedLinks = count("routed");
  const supplementalLinks = entries.filter(({ sources }) =>
    sources.some(({ supplemental }) => supplemental),
  ).length;
  return {
    ...summary,
    links: entries.length,
    unresolved: entries.filter(({ redirectUrl }) => redirectUrl).length,
    ...((rssLinks || summary.rssLinks !== undefined) && { rssLinks }),
    ...((gdeltLinks || summary.gdeltLinks !== undefined) && { gdeltLinks }),
    ...((routedLinks || summary.routedLinks !== undefined) && { routedLinks }),
    ...((supplementalLinks || summary.supplementalLinks !== undefined) && {
      supplementalLinks,
    }),
  };
}

export function appendSupplementalReport(
  report: Compilation,
  supplement: Compilation,
): Compilation {
  const filter = domainFilter(report.options);
  const entries = new Map<string, Entry>();
  report.entries.forEach((entry, index) =>
    addEntry(entries, entry, String(index)),
  );
  const queries = [...report.queries];
  const queryKey = (query: Compilation["queries"][number]) =>
    JSON.stringify([query.text.trim(), query.groupId]);
  const byQuery = new Map(
    queries.map((query, index) => [queryKey(query), index]),
  );
  const debugLinks = report.debugLinks && [...report.debugLinks];
  let changed = false;
  for (const article of supplement.entries) {
    const direct = article.url ? publicLink(article.url) : null;
    const redirect =
      !direct && article.redirectUrl
        ? gotoLink(article.redirectUrl, "https://www.google.com")
        : null;
    const url = direct?.href || redirect?.href;
    if (
      !url ||
      entries.has(url) ||
      (direct &&
        filter(article.publisherDomain ?? direct.hostname.replace(/\.$/, "")))
    )
      continue;
    const sources = article.sources.flatMap((source): Source[] => {
      const query = supplement.queries[source.queryIndex];
      if (!query) return [];
      const key = queryKey(query);
      let index = byQuery.get(key);
      if (index === undefined) {
        index = queries.length;
        queries.push(query);
        byQuery.set(key, index);
      }
      return [{ ...source, queryIndex: index, supplemental: true }];
    });
    if (!sources.length) continue;
    changed = true;
    addEntry(
      entries,
      {
        ...article,
        sources,
        ...(!article.detectedAt &&
          !article.publishedAt && { detectedAt: supplement.generatedAt }),
      },
      url,
    );
    debugLinks?.push(
      ...sources.map((source) => ({
        ...source,
        title: article.title,
        url: article.url,
        ...(article.redirectUrl && { redirectUrl: article.redirectUrl }),
        filterReason: null,
      })),
    );
  }
  if (!changed) return report;
  const rows = [...entries.values()];
  return {
    ...report,
    queries,
    ...(debugLinks && { debugLinks }),
    entries: rankReportEntries(rows, report.importantKeywords, {
      ...report.options,
      resultLangs: report.options.resultLanguageFilter,
    }),
    summary: augmentedSummary(report.summary, rows),
  };
}

export function applyGotoDestinations(
  report: Compilation,
  targets: Map<string, string>,
): Compilation {
  const filter = domainFilter(report.options);
  const unique = new Map<string, Entry>();
  let filtered = report.summary.filtered;
  for (const [index, item] of report.entries.entries()) {
    const target = item.redirectUrl && targets.get(item.redirectUrl);
    if (!target) {
      addEntry(unique, { ...item, sources: [...item.sources] }, String(index));
      continue;
    }
    const host = new URL(target).hostname.replace(/\.$/, "");
    if (filter(host)) {
      filtered++;
      continue;
    }
    const { redirectUrl, ...rest } = item;
    addEntry(
      unique,
      {
        ...rest,
        url: target,
        display: host,
        visitAlias: visitKey(redirectUrl) ?? undefined,
        sources: [...item.sources],
      },
      String(index),
    );
  }
  const entries = rankReportEntries(
    [...unique.values()],
    report.importantKeywords,
    {
      ...report.options,
      resultLangs: report.options.resultLanguageFilter,
    },
  );
  const debugLinks = report.debugLinks?.map((link) => {
    const target =
      !link.url && link.redirectUrl && targets.get(link.redirectUrl);
    if (!target) return link;
    const host = new URL(target).hostname.replace(/\.$/, "");
    return { ...link, url: target, filterReason: filter(host) };
  });
  return {
    ...report,
    entries,
    ...(debugLinks && { debugLinks }),
    summary: {
      ...augmentedSummary(report.summary, entries),
      ...(report.mode === "internal" && {
        savedLinks: entries.filter((entry) =>
          entry.sources.some(({ source }) => source === "saved"),
        ).length,
        rssLinks: entries.filter((entry) =>
          entry.sources.some(({ source }) => source === "rss"),
        ).length,
      }),
      links: entries.length,
      filtered: debugLinks
        ? debugLinks.filter((entry) => entry.filterReason).length
        : filtered,
      unresolved: entries.filter((entry) => entry.redirectUrl).length,
    },
  };
}

export function isRenderedReport(value: unknown): value is Compilation {
  if (!value || typeof value !== "object") return false;
  const report = value as Compilation;
  return (
    !!report.options &&
    !!report.summary &&
    Array.isArray(report.options.allowedDomains) &&
    Array.isArray(report.options.excludedDomains) &&
    Array.isArray(report.entries) &&
    Array.isArray(report.queries) &&
    Array.isArray(report.pages) &&
    Array.isArray(report.diagnostics) &&
    Array.isArray(report.answers)
  );
}

function escape(value: string) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character] ?? "",
  );
}

function markedHtml(value: string, marks?: TextMark[]) {
  return markedParts(value, marks)
    .map(({ text, kind }) => {
      const safeText = escape(text);
      return kind === "normal"
        ? safeText
        : `<mark class="${kind}">${safeText}</mark>`;
    })
    .join("");
}

function attributes(values: Record<string, string | number | undefined>) {
  return Object.entries(values)
    .map(([name, value]) =>
      value === undefined ? "" : ` ${name}="${escape(String(value))}"`,
    )
    .join("");
}

export function renderReport(
  report: Compilation,
  highlight = false,
  importantColor = defaultImportantKeywordColor,
) {
  const priorityStyle = importantKeywordStyle(importantColor);
  const { summary, generatedAt, profileName, options } = report;
  const queryLabel = (index: number) =>
    escape(report.queries[index]?.text ?? "");
  const queryLinks = report.queries
    .map((query) =>
      !("url" in query) || report.mode === "internal"
        ? "<li>" +
          escape(query.text) +
          ("routedOnly" in query
            ? " · Перенос из отчётов"
            : "cacheOnly" in query
              ? " · Из кэша"
              : "gdeltOnly" in query
                ? " · GDELT"
                : "rssOnly" in query
                  ? summary.gdeltLinks === undefined
                    ? " · Только RSS"
                    : " · RSS и GDELT"
                  : "") +
          "</li>"
        : '<li><a href="' +
          escape(query.url) +
          '" rel="noopener noreferrer">' +
          escape(query.text) +
          "</a></li>",
    )
    .join("");
  const marks = highlight ? reportKeywordMarks(report) : undefined;
  const entries = report.entries
    .map((entry, index) => {
      const match = marks?.(entry);
      const title =
        '<span data-grm-field="title">' +
        markedHtml(entry.title || entry.display, match?.title) +
        "</span>";
      const href = entry.url ?? entry.redirectUrl;
      const target = href ? publicLink(href) : null;
      const heading = target
        ? '<a class="report-article-link"' +
          attributes(reportArticleLink) +
          ' href="' +
          escape(target.href) +
          '" rel="noopener noreferrer">' +
          title +
          "</a>"
        : title;
      const origins = entry.sources
        .map((item) => {
          const query = queryLabel(item.queryIndex);
          return (
            "<li" +
            attributes(reportOriginAttributes(item)) +
            ">" +
            escape(sources[item.source] ?? item.source) +
            (item.supplemental ? " · Дополняющий запуск" : "") +
            (item.page > 0 ? " · стр. " + item.page : "") +
            (query
              ? ' · <span data-grm-field="query">' + query + "</span>"
              : "") +
            "</li>"
          );
        })
        .join("");
      const publishedAt = entry.publishedAt && escape(entry.publishedAt);
      const detectedAt = entry.detectedAt && escape(entry.detectedAt);
      return (
        '<li><article class="' +
        reportArticleClass +
        '"' +
        attributes(reportArticleAttributes(entry, target, index + 1)) +
        '><h3 class="report-article-title">' +
        heading +
        "</h3><small>" +
        escape(
          entry.redirectUrl
            ? "Google /goto · конечный адрес не подтверждён"
            : entry.publisherDomain
              ? entry.publisherDomain + " · через Google Новости"
              : entry.display || "Адрес не разрешён",
        ) +
        "</small>" +
        (publishedAt
          ? `<p>Публикация · <time data-grm-field="published-at" datetime="${publishedAt}">${publishedAt}</time></p>`
          : detectedAt
            ? `<p>${entry.sources.some(({ source }) => source === "gdelt") ? "Обнаружено GDELT" : "Обнаружено"} · <time data-grm-field="detected-at" datetime="${detectedAt}">${detectedAt}</time></p>`
            : "") +
        (entry.snippet
          ? '<p class="report-article-snippet"' +
            attributes(reportArticleSnippet) +
            ">" +
            markedHtml(entry.snippet, match?.snippet) +
            "</p>"
          : "") +
        "<ul>" +
        origins +
        "</ul></article></li>"
      );
    })
    .join("");
  const answers = report.answers
    .map(
      (answer) =>
        "<li><strong>" +
        queryLabel(answer.queryIndex) +
        "</strong><p>" +
        escape(answer.text) +
        "</p></li>",
    )
    .join("");
  const pages = report.pages
    .map(
      (page) =>
        "<tr><td>" +
        queryLabel(page.queryIndex) +
        "</td><td>" +
        escape(sources[page.source]) +
        "</td><td>" +
        page.page +
        "</td><td>" +
        page.count +
        "</td></tr>",
    )
    .join("");
  const warnings = report.diagnostics
    .map(
      (item) =>
        "<li>" +
        queryLabel(item.queryIndex) +
        " · " +
        escape(sources[item.source]) +
        " · стр. " +
        item.firstPage +
        "–" +
        item.lastPage +
        " · " +
        escape(item.message) +
        "</li>",
    )
    .join("");

  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(profileName)} — Google Region Monitor</title>
<style>body{margin:2rem auto;max-width:70rem;padding:0 1.2rem;font:1rem/1.5 system-ui,sans-serif;color:#172338}
a{color:#1857c3}h1{font-size:2.1rem}li{margin:.5rem 0}article{padding:.75rem;border-bottom:1px solid #cbd6e6}article p{margin:.25rem 0}table{border-collapse:collapse;width:100%}td,th{padding:.5rem;text-align:left;border-bottom:1px solid #cbd6e6}main{overflow-wrap:anywhere}mark.important{background:${priorityStyle.backgroundColor};color:${priorityStyle.color};border-bottom:2px solid currentColor}</style></head>
<body><main><h1>${escape(profileName)} — поисковая выдача</h1>
${report.finalizationNotice ? `<p>${escape(report.finalizationNotice)}</p>` : ""}
<p>Сформировано <time datetime="${escape(generatedAt)}">${escape(generatedAt)}</time> · ${report.mode === "internal" ? "Внутренний отчёт" : escape(report.mode)}</p>
<p>Период ${escape(report.dateRange ? report.dateRange.from + " — " + report.dateRange.to : report.period)} · ${report.mode === "internal" ? "" : "Страниц на запрос " + options.pagesPerQuery + " · "}Регион ${escape(options.region || "—")}${report.mode === "internal" ? "" : " · Язык интерфейса " + escape(options.interfaceLang || "—") + " · Фильтр языка результатов " + escape(options.resultLanguageFilter || "—")}</p>
<p>Разрешённые домены ${escape(options.allowedDomains.join(", ") || "—")} · Исключённые домены ${escape(options.excludedDomains.join(", ") || "—")}</p>
<p>${report.mode === "internal" ? "" : `Страниц ${summary.pages} из ${summary.expectedPages} · `}Ссылок ${summary.links}${summary.savedLinks !== undefined ? ` · Из сохранённых отчётов ${summary.savedLinks}` : ""}${summary.rssLinks !== undefined ? ` · Из RSS ${summary.rssLinks}` : ""}${summary.gdeltLinks !== undefined ? ` · Из GDELT ${summary.gdeltLinks}` : ""}${summary.routedLinks !== undefined ? ` · Из других отчётов ${summary.routedLinks}` : ""}${summary.supplementalLinks !== undefined ? ` · Дополняющие запуски ${summary.supplementalLinks}` : ""} · Отфильтровано ${summary.filtered} · Ссылок без конечного адреса ${summary.unresolved}</p>
${warnings && "<h2>Диагностика</h2><ul>" + warnings + "</ul>"}
${answers && "<h2>Ответы Google AI</h2><ul>" + answers + "</ul>"}
${queryLinks && "<h2>Поисковые запросы</h2><ul>" + queryLinks + "</ul>"}
<h2>Результаты</h2><ol${attributes(reportArticleList)}>${entries}</ol>${entries ? "" : "<p>В выдаче нет доступных ссылок.</p>"}
${pages && "<h2>Статистика страниц</h2><table><thead><tr><th>Запрос</th><th>Источник</th><th>Страница</th><th>Ссылок</th></tr></thead><tbody>" + pages + "</tbody></table>"}</main></body></html>`;
}
