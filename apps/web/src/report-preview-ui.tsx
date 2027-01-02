import { type SearchDateRange } from "../../../packages/core/src/search-url";
import {
  parseReportDomains,
  reportDomainFilterLength,
} from "../../../packages/core/src/report-domains";
import { importantKeywordStyle } from "../../../packages/core/src/text-marks";
import {
  reportArticleAttributes,
  reportArticleClass,
  reportArticleLink,
  reportArticleList,
  reportArticleSnippet,
  reportOriginAttributes,
} from "../../../packages/core/src/report-article-markup";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api, messageFor, write } from "./api";
import { SearchQueryLink } from "./search-query-link";
import { periodLabel } from "./search-period";
import { Pagination } from "./pagination";
import { useReportHighlights } from "./report-highlights";
import { ReportLinks } from "./report-links";
import { dateLabel, ErrorNotice } from "./security-ui";
import { CountryChoices, countryName } from "./profile-choices";

type Mark = {
  keys: string[];
  expires: number;
  signature: string;
  visited: boolean;
};
const preference = "grm-report-articles";
function articlePreference() {
  try {
    const saved = localStorage.getItem(preference);
    if (saved && ["25", "50", "100", "all"].includes(saved)) return saved;
  } catch {
    // The browser may have disabled storage.
  }
  return "25";
}

type ReportArticle = {
  title: string;
  snippet: string;
  display: string;
  publisherDomain?: string;
  url: string | null;
  redirectUrl?: string;
  publishedAt?: string;
  detectedAt?: string;
  media?: { kind: string; country: string | null };
  sources: {
    source: string;
    queryIndex: number;
    page: number;
    supplemental?: true;
  }[];
};

type Preview = {
  cursor: string;
  live?: boolean;
  keywordHighlightColor?: string | null;
  profileName?: string;
  profileRegion?: string | null;
  personal?: boolean;
  internal?: boolean;
  canExport?: boolean;
  marks?: (Mark | null)[];
  batch?: { after: number; entries: ReportArticle[] };
  pageInfo?: { total: number; page: number; size: number };
  version?: {
    id: string;
    version: number;
    status: string;
    hasHtml: boolean;
    canDelete?: boolean;
    generatedAt: string;
    canClassifyMedia?: boolean;
    mediaEnabled?: boolean;
    mediaQueued?: boolean;
    mediaError?: string | null;
  };
  content?: {
    summary?: {
      links: number;
      unresolved: number;
      pages: number;
      rssLinks?: number;
      gdeltLinks?: number;
      routedLinks?: number;
      supplementalLinks?: number;
      savedLinks?: number;
    };
    queries?: {
      text: string;
      url?: string;
      groupId?: string | null;
      groupName?: string;
      rssOnly?: boolean;
      gdeltOnly?: boolean;
      routedOnly?: boolean;
      cacheOnly?: boolean;
    }[];
    importantKeywords?: string[];
    period?: string;
    dateRange?: SearchDateRange;
    mode?: string;
    options?: {
      region?: string;
      interfaceLang?: string;
      resultLanguageFilter?: string;
      searchType?: string;
      allowedDomains?: string[];
      excludedDomains?: string[];
    };

    finalizationNotice?: string;
    diagnostics?: { message: string; queryIndex: number; source: string }[];
    answers?: { text: string; queryIndex: number; source: string }[];
    pages?: {
      queryIndex: number;
      source: string;
      page: number;
      count: number;
    }[];
    entries?: ReportArticle[];
  } | null;
};

const labels: Record<string, string> = {
  web: "Веб-поиск",
  news: "Новости",
  ai_mode: "AI Mode",
  scrape: "Scrape",
  rss: "RSS",
  gdelt: "GDELT Web NGrams",
  routed: "Из другого отчёта",
  saved: "Сохранённые отчёты",
};

function articleUrl(value?: string | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    // Older reports may contain missing or malformed result URLs.
  }
}

export function ReportPreview({
  title,
  path,
  canExport,
  onDeleted,
}: {
  title: string;
  path: string;
  canExport: boolean;
  onDeleted?(): void;
}) {
  const [report, setReport] = useState<Preview & { viewPath: string }>();
  const [error, setError] = useState("");
  const [queryIndexes, setQueryIndexes] = useState<number[]>([]);
  const [search, setSearch] = useState("");
  const [keyword, setKeyword] = useState("");
  const [allowedText, setAllowedText] = useState("");
  const [excludedText, setExcludedText] = useState("");
  const [allowedDomains, setAllowedDomains] = useState("");
  const [excludedDomains, setExcludedDomains] = useState("");
  const [chosenMediaFilter, setMediaFilter] = useState<string>();
  const [mediaCountry, setMediaCountry] = useState<string>();
  const include = parseReportDomains(allowedText)?.join(",");
  const exclude = parseReportDomains(excludedText)?.join(",");
  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyword(search.trim());
      if (include !== undefined) setAllowedDomains(include);
      if (exclude !== undefined) setExcludedDomains(exclude);
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search, include, exclude]);
  const queryFilter = queryIndexes.join(",");
  const [size, setSize] = useState(articlePreference);
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(new Set<string>());
  const [actionError, setActionError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [changingMedia, setChangingMedia] = useState(false);
  const status = report?.version;
  const region =
    report?.content?.options?.region?.trim() || report?.profileRegion?.trim();
  const country = (mediaCountry ?? region ?? "").toUpperCase();
  const eligible = /^[A-Z]{2}$/.test(country);
  const defaultMediaFilter = eligible && !report?.internal ? "country" : "all";
  const requestedMediaFilter = chosenMediaFilter ?? defaultMediaFilter;
  const mediaFilter =
    eligible || requestedMediaFilter === "pending"
      ? requestedMediaFilter
      : "all";
  const viewPath =
    path +
    "?" +
    new URLSearchParams({
      page: String(page),
      items: size,
      queries: queryFilter,
      q: keyword,
      ...(allowedDomains && { allowedDomains }),
      ...(excludedDomains && { excludedDomains }),
      ...(mediaFilter !== "all" && {
        mediaFilter,
        ...(eligible && { mediaCountry: country }),
      }),
      watch: "background",
    });
  const articlesReady =
    report?.viewPath === viewPath &&
    keyword === search.trim() &&
    include === allowedDomains &&
    exclude === excludedDomains;

  async function mark(mark: Mark | null | undefined) {
    if (!mark) return;
    setPending((current) => new Set([...current, ...mark.keys]));
    try {
      const { keys, signature, expires } = mark;
      await write("account/report-visits", "POST", {
        keys,
        signature,
        expires,
      });
      setReport(
        (current) =>
          current && {
            ...current,
            marks: current.marks?.map((row) =>
              row?.keys.some((key) => keys.includes(key))
                ? { ...row, visited: true }
                : row,
            ),
          },
      );
      setActionError("");
    } catch (failure) {
      setActionError(messageFor(failure));
    } finally {
      setPending(
        (current) =>
          new Set([...current].filter((key) => !mark.keys.includes(key))),
      );
    }
  }

  async function remove(id: string) {
    if (
      !window.confirm(
        "Удалить эту версию отчёта? Содержимое версии будет удалено.",
      )
    )
      return;
    setDeleting(true);
    try {
      await api("reports/" + id, { method: "DELETE" });
      setReport(undefined);
      setPage(1);
      setReload((value) => value + 1);
      onDeleted?.();
    } catch (failure) {
      setActionError(messageFor(failure));
    } finally {
      setDeleting(false);
    }
  }

  async function changeMedia(id: string, enabled: boolean) {
    setChangingMedia(true);
    try {
      await write("reports/" + id + "/media-regionality", "PUT", { enabled });
      setReload((count) => count + 1);
      setActionError("");
    } catch (failure) {
      setActionError(messageFor(failure));
    } finally {
      setChangingMedia(false);
    }
  }

  useEffect(() => {
    let cursor = "";
    let timer: ReturnType<typeof setTimeout>;
    let live = false;
    let loaded = 0;
    let total = 0;
    let restarts = 0;
    const controller = new AbortController();
    async function refresh() {
      let delay = 3000;
      try {
        const loading = size === "all" && (!cursor || loaded < total);
        const fallback = loading && restarts >= 2;
        const params = new URLSearchParams({ known: fallback ? "" : cursor });
        if (loading && !fallback)
          params.set("batch", loaded + ":" + (loaded ? 200 : 50));
        const { batch: receivedBatch, ...value } = await api<Preview>(
          viewPath + "&" + params,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const batch = loading ? receivedBatch : undefined;
        const changed = value.cursor !== cursor;
        if (changed && loading && loaded) restarts++;
        cursor = value.cursor;
        live = Boolean(value.live);
        total = value.pageInfo?.total ?? 0;
        if (batch) loaded = batch.after + batch.entries.length;
        else if (changed || value.content)
          loaded = value.content?.entries?.length ?? 0;

        setReport((previous) => {
          if (batch && previous?.content && previous.viewPath === viewPath) {
            return {
              ...previous,
              ...value,
              content: {
                ...previous.content,
                entries: [
                  ...(previous.content.entries ?? []),
                  ...batch.entries,
                ],
              },
              marks: [...(previous.marks ?? []), ...(value.marks ?? [])],
            };
          }
          return { ...(changed ? undefined : previous), ...value, viewPath };
        });
        setError("");
        delay =
          size === "all" && loaded < total
            ? 60
            : live
              ? 1200
              : size === "all"
                ? 8000
                : 3000;
      } catch (failure) {
        if (!controller.signal.aborted) setError(messageFor(failure));
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => void refresh(), delay);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [viewPath, reload, size]);

  const shown = (index: number) =>
    !queryIndexes.length || queryIndexes.includes(index);
  const science = report?.content;
  const list = useRef<HTMLOListElement>(null);
  const articles = articlesReady ? science?.entries : undefined;
  const color = report?.keywordHighlightColor;
  const articleOffset = report?.pageInfo
    ? (report.pageInfo.page - 1) * report.pageInfo.size
    : 0;
  useReportHighlights(list, science, articles, color != null);
  const priorityStyle =
    color == null ? undefined : importantKeywordStyle(color);

  const reportQueries = science?.queries ?? [];
  const queryGroups = new Map<
    string | null,
    ((typeof reportQueries)[number] & { index: number })[]
  >();
  reportQueries.forEach((query, index) => {
    const key = query.groupId ?? null;
    const group = queryGroups.get(key);
    if (group) group.push({ ...query, index });
    else queryGroups.set(key, [{ ...query, index }]);
  });
  const occurrences = new Map<string, number>();
  function setQueries(indexes: number[], checked: boolean) {
    setQueryIndexes((previous) =>
      checked
        ? [...new Set([...previous, ...indexes])].sort((a, b) => a - b)
        : previous.filter((item) => !indexes.includes(item)),
    );
    setPage(1);
  }

  return (
    <section className="panel stack">
      <h2>{report?.internal ? "Внутренний отчёт" : title}</h2>
      {report?.profileName && (
        <p className="report-profile-label">
          <strong>Профиль «{report.profileName}»</strong>
          {!report.internal &&
            (report.personal === true ? " · Личный отчёт" : " · Общий отчёт")}
        </p>
      )}
      <ErrorNotice>{error || actionError}</ErrorNotice>
      {!report && !error && <p role="status">Загружаем отчёт…</p>}
      {report?.cursor === "empty" && <p>Результат пока недоступен.</p>}
      {report?.live && (
        <p role="status">Уточняем конечные адреса найденных ссылок…</p>
      )}
      {report?.version && (
        <>
          <p>
            Версия {report.version.version} ·{" "}
            {dateLabel(report.version.generatedAt)}
            {report.version.status === "PARTIAL" && " · Частичный результат"}
          </p>
          <ReportLinks
            {...report.version}
            canExport={report.canExport ?? canExport}
          />
          {status?.canClassifyMedia && (
            <div className="actions">
              <button
                type="button"
                className="outline"
                disabled={changingMedia}
                onClick={() =>
                  void changeMedia(status.id, !status.mediaEnabled)
                }
              >
                {status.mediaEnabled
                  ? "Выключить определение страны СМИ"
                  : "Определить страну СМИ"}
              </button>
              {status.mediaEnabled && status.mediaError && (
                <button
                  type="button"
                  className="outline"
                  disabled={changingMedia}
                  onClick={() => void changeMedia(status.id, true)}
                >
                  Повторить обработку
                </button>
              )}
            </div>
          )}
          {status?.mediaEnabled && status.mediaError && (
            <p role="status">Сбой определения страны · {status.mediaError}</p>
          )}
          {status?.mediaEnabled && status.mediaQueued && !status.mediaError && (
            <p role="status">Определение страны СМИ в очереди</p>
          )}
          {report.version.canDelete && (
            <button
              type="button"
              className="outline"
              disabled={deleting}
              onClick={() => void remove(report.version!.id)}
            >
              Удалить версию отчёта
            </button>
          )}
        </>
      )}
      {science?.period && (
        <p>Период поиска · {periodLabel(science.period, science.dateRange)}</p>
      )}
      {report?.content?.summary && (
        <p>
          {!report.internal && `Страниц ${report.content.summary.pages} · `}
          Ссылок {report.content.summary.links}
          {report.content.summary.savedLinks !== undefined
            ? ` · Из сохранённых отчётов ${report.content.summary.savedLinks}`
            : ""}
          {report.content.summary.rssLinks !== undefined
            ? ` · Из RSS ${report.content.summary.rssLinks}`
            : ""}
          {report.content.summary.gdeltLinks !== undefined
            ? ` · Из GDELT ${report.content.summary.gdeltLinks}`
            : ""}
          {report.content.summary.routedLinks !== undefined
            ? ` · Из других отчётов ${report.content.summary.routedLinks}`
            : ""}
          {report.content.summary.supplementalLinks !== undefined
            ? ` · Дополняющие запуски ${report.content.summary.supplementalLinks}`
            : ""}{" "}
          · Без конечного адреса {report.content.summary.unresolved}
        </p>
      )}
      {report?.internal && report.content?.summary?.links === 0 && (
        <p>
          За выбранный период совпадений в сохранённых отчётах и кэше источников
          нет.
        </p>
      )}
      {science && (
        <div className="stack report-filters">
          <div className="report-filter-fields">
            <label>
              Страна источника
              <select
                value={eligible ? country : ""}
                onChange={(event) => {
                  setMediaCountry(event.target.value);
                  setPage(1);
                }}
              >
                <option value="">Выберите страну</option>
                <CountryChoices current={eligible ? country : undefined} />
              </select>
            </label>
            <label>
              Фильтр по стране
              <select
                value={mediaFilter}
                onChange={(event) => {
                  setMediaFilter(event.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Все найденные</option>
                <option value="country" disabled={!eligible}>
                  Только ссылки выбранной страны
                </option>
                <option value="with_pending" disabled={!eligible}>
                  Ссылки выбранной страны и необработанные
                </option>
                <option value="pending">Только необработанные ссылки</option>
              </select>
            </label>
            <label>
              Поиск по заголовкам и аннотациям
              <input
                type="search"
                value={search}
                maxLength={200}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <label>
              Разрешённые домены
              <textarea
                rows={2}
                placeholder="example.com, .ru"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={include === undefined}
                aria-describedby="report-domain-help"
                maxLength={reportDomainFilterLength}
                value={allowedText}
                onChange={(event) => setAllowedText(event.target.value)}
              />
            </label>
            <label>
              Исключённые домены
              <textarea
                rows={2}
                placeholder="news.example.com, .net"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={exclude === undefined}
                aria-describedby="report-domain-help"
                maxLength={reportDomainFilterLength}
                value={excludedText}
                onChange={(event) => setExcludedText(event.target.value)}
              />
            </label>
          </div>
          <small id="report-domain-help" className="muted">
            Укажите сайт или доменную зону. Списки можно вводить через запятую
            или с новой строки.
          </small>
          <ErrorNotice>
            {include === undefined || exclude === undefined
              ? "Проверьте адреса и длину списка доменов."
              : ""}
          </ErrorNotice>
          {(allowedText || excludedText) && (
            <button
              type="button"
              className="outline"
              onClick={() => {
                setAllowedText("");
                setExcludedText("");
              }}
            >
              Сбросить домены
            </button>
          )}
          {reportQueries.length > 0 && (
            <details open={reportQueries.length <= 6 || undefined}>
              <summary>
                Запросы отчёта
                {queryIndexes.length > 0
                  ? " · выбрано " + queryIndexes.length
                  : " · все"}
              </summary>
              <div className="stack query-launch">
                {queryIndexes.length > 0 && (
                  <button
                    className="outline"
                    type="button"
                    onClick={() => {
                      setQueryIndexes([]);
                      setPage(1);
                    }}
                  >
                    Показать все запросы
                  </button>
                )}
                {[...queryGroups].map(([groupId, queries]) => {
                  const name =
                    queries[0].groupName ??
                    (groupId ? "Группа " + groupId : "Без группы");
                  const selected = queries.filter(({ index }) =>
                    queryIndexes.includes(index),
                  ).length;
                  const all = selected === queries.length;
                  return (
                    <fieldset
                      className="report-query-group"
                      key={groupId ?? ""}
                    >
                      <legend>{name}</legend>
                      {queries.length > 1 && (
                        <button
                          className="outline"
                          type="button"
                          aria-label={
                            (all ? "Снять выбор группы " : "Выбрать группу ") +
                            name
                          }
                          onClick={() =>
                            setQueries(
                              queries.map(({ index }) => index),
                              !all,
                            )
                          }
                        >
                          {all ? "Снять выбор группы" : "Выбрать всю группу"} ·{" "}
                          {selected} из {queries.length}
                        </button>
                      )}
                      {queries.map((query) => (
                        <div className="query-row" key={query.index}>
                          <label>
                            <input
                              type="checkbox"
                              checked={queryIndexes.includes(query.index)}
                              onChange={(event) =>
                                setQueries([query.index], event.target.checked)
                              }
                            />
                            <span className="sr-only">
                              Фильтровать по запросу {query.text}
                            </span>
                          </label>
                          {query.rssOnly ||
                          query.gdeltOnly ||
                          query.routedOnly ||
                          query.cacheOnly ? (
                            <span>
                              {query.text}{" "}
                              <small className="muted">
                                {query.routedOnly
                                  ? "· Перенос из отчётов"
                                  : query.cacheOnly
                                    ? "· Из кэша"
                                    : query.gdeltOnly
                                      ? "· GDELT"
                                      : science.summary?.gdeltLinks ===
                                          undefined
                                        ? "· Только RSS"
                                        : "· RSS и GDELT"}
                              </small>
                            </span>
                          ) : report?.internal ? (
                            <span>{query.text}</span>
                          ) : (
                            <SearchQueryLink
                              query={query.text}
                              settings={{
                                ...science.options,
                                period: science.period,
                                dateRange: science.dateRange,
                                mode: science.mode,
                              }}
                            />
                          )}
                        </div>
                      ))}
                    </fieldset>
                  );
                })}
              </div>
            </details>
          )}
          {articlesReady &&
            (queryFilter ||
              keyword ||
              allowedDomains ||
              excludedDomains ||
              mediaFilter !== "all") &&
            report?.pageInfo && (
              <p>Совпадений среди статей — {report.pageInfo.total}</p>
            )}
        </div>
      )}
      {report?.content?.finalizationNotice && (
        <p role="status">{report.content.finalizationNotice}</p>
      )}
      {!!report?.content?.diagnostics?.length && (
        <details>
          <summary>
            Предупреждения · {report.content.diagnostics.length}
          </summary>
          <ul>
            {report.content.diagnostics
              .filter((item) => shown(item.queryIndex))
              .map((item, index) => (
                <li key={index}>
                  {item.message} · {labels[item.source] ?? item.source}
                </li>
              ))}
          </ul>
        </details>
      )}
      {!!report?.content?.answers?.length && (
        <details>
          <summary>Ответы Google AI</summary>
          <ul>
            {report.content.answers
              .filter((item) => shown(item.queryIndex))
              .map((item, index) => (
                <li key={index}>{item.text}</li>
              ))}
          </ul>
        </details>
      )}
      {!!report?.content?.pages?.length && (
        <details>
          <summary>Статистика страниц</summary>
          <ul>
            {report.content.pages
              .filter((item) => shown(item.queryIndex))
              .map((item, index) => (
                <li key={index}>
                  {report.content?.queries?.[item.queryIndex]?.text} ·{" "}
                  {labels[item.source] ?? item.source} · стр. {item.page} ·
                  ссылок {item.count}
                </li>
              ))}
          </ul>
        </details>
      )}
      {report?.pageInfo && report.pageInfo.total > 0 && (
        <label>
          Статьи в отчёте
          <select
            value={size}
            onChange={(event) => {
              const value = event.target.value;
              try {
                localStorage.setItem(preference, value);
              } catch {
                /* Optional browser storage. */
              }
              setPage(1);
              setSize(value);
            }}
          >
            <option value="25">По 25 на странице</option>
            <option value="50">По 50 на странице</option>
            <option value="100">По 100 на странице</option>
            <option value="all">Показать все статьи</option>
          </select>
        </label>
      )}
      {science &&
        !articlesReady &&
        include !== undefined &&
        exclude !== undefined &&
        !error && <p role="status">Обновляем список статей…</p>}
      {articles &&
        size === "all" &&
        report?.pageInfo &&
        articles.length < report.pageInfo.total && (
          <p role="status">
            Загружено {articles.length} из {report.pageInfo.total} статей…
          </p>
        )}
      {articles && (
        <ol
          ref={list}
          className="report-results"
          {...reportArticleList}
          style={
            priorityStyle &&
            ({
              "--important-keyword-background": priorityStyle.backgroundColor,
              "--important-keyword-text": priorityStyle.color,
            } as CSSProperties)
          }
          start={articleOffset + 1}
        >
          {articles.map((entry, index) => {
            const target = articleUrl(entry.url ?? entry.redirectUrl);
            // A row must never be reused for a different link while a click is in progress.
            const identity = JSON.stringify([target?.href, entry.title]);
            const heading = (
              <span data-article-text="title" data-grm-field="title">
                {entry.title || entry.display}
              </span>
            );
            const occurrence = (occurrences.get(identity) ?? 0) + 1;
            occurrences.set(identity, occurrence);
            const receipt = report?.marks?.[index];
            const visited =
              receipt?.visited || receipt?.keys.some((key) => pending.has(key));
            return (
              <li key={identity + ":" + occurrence} data-article-index={index}>
                <article
                  className={reportArticleClass + " stack compact"}
                  {...reportArticleAttributes(
                    entry,
                    target,
                    articleOffset + index + 1,
                  )}
                >
                  <h3 className="report-article-title">
                    <strong>
                      {target ? (
                        <a
                          href={target.href}
                          {...reportArticleLink}
                          className={
                            visited
                              ? "report-article-link visited-report-link"
                              : "report-article-link"
                          }
                          data-visited={visited || undefined}
                          onClick={() => void mark(receipt)}
                          onAuxClick={(event) => {
                            if (event.button === 1) void mark(receipt);
                          }}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {heading}
                        </a>
                      ) : (
                        heading
                      )}
                    </strong>
                  </h3>
                  {!entry.url && entry.redirectUrl ? (
                    <small className="muted">
                      Google /goto · ожидает раскрытия
                    </small>
                  ) : target ? (
                    <small
                      title={
                        entry.media?.kind !== "social" && entry.media?.country
                          ? countryName(entry.media.country)
                          : undefined
                      }
                    >
                      {entry.publisherDomain
                        ? entry.publisherDomain + " · через Google Новости"
                        : target.hostname}
                      {entry.media?.kind !== "social" &&
                        entry.media?.country &&
                        " · " +
                          (entry.media.kind === "media"
                            ? "Страна СМИ: "
                            : "Страна сайта: ") +
                          countryName(entry.media.country)}
                      {status?.mediaEnabled &&
                        entry.media?.kind !== "social" &&
                        !entry.media?.country &&
                        " · Страна не определена"}
                    </small>
                  ) : null}
                  {entry.publishedAt && (
                    <small>
                      Публикация ·{" "}
                      <time
                        data-grm-field="published-at"
                        dateTime={entry.publishedAt}
                      >
                        {dateLabel(entry.publishedAt)}
                      </time>
                    </small>
                  )}
                  {!entry.publishedAt && entry.detectedAt && (
                    <small>
                      {entry.sources.some(({ source }) => source === "gdelt")
                        ? "Обнаружено GDELT"
                        : "Обнаружено"}{" "}
                      ·{" "}
                      <time
                        data-grm-field="detected-at"
                        dateTime={entry.detectedAt}
                      >
                        {dateLabel(entry.detectedAt)}
                      </time>
                    </small>
                  )}
                  {entry.snippet && (
                    <span
                      className="report-article-snippet"
                      data-article-text="snippet"
                      {...reportArticleSnippet}
                    >
                      {entry.snippet}
                    </span>
                  )}
                  <div className="report-keyword-tags" data-article-keywords />
                  <small>
                    {entry.sources.map((row, sourceIndex) => {
                      const query = science?.queries?.[row.queryIndex]?.text;
                      return (
                        <span
                          key={sourceIndex}
                          {...reportOriginAttributes(row)}
                        >
                          {sourceIndex > 0 && " / "}
                          {labels[row.source] ?? row.source}
                          {row.supplemental && " · Дополняющий запуск"}
                          {row.page > 0 && " · стр. " + row.page}
                          {query && (
                            <>
                              {" · "}
                              <span data-grm-field="query">{query}</span>
                            </>
                          )}
                        </span>
                      );
                    })}
                  </small>
                </article>
              </li>
            );
          })}
        </ol>
      )}
      {articlesReady && !!report?.pageInfo?.size && (
        <Pagination
          offset={(report.pageInfo.page - 1) * report.pageInfo.size}
          nextOffset={
            report.pageInfo.page * report.pageInfo.size < report.pageInfo.total
              ? report.pageInfo.page * report.pageInfo.size
              : null
          }
          pages={Math.ceil(report.pageInfo.total / report.pageInfo.size)}
          size={report.pageInfo.size}
          onChange={(offset) => {
            setPage(Math.floor(offset / report.pageInfo!.size) + 1);
          }}
        />
      )}
    </section>
  );
}
