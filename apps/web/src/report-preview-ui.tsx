import {
  googleSearchUrl,
  type SearchDateRange,
} from "../../../packages/core/src/search-url";
import { useEffect, useState } from "react";
import { api, messageFor, write } from "./api";
import { periodLabel } from "./search-period";
import { Pagination } from "./pagination";
import { ReportLinks } from "./report-links";
import { dateLabel, ErrorNotice } from "./security-ui";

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

type Preview = {
  cursor: string;
  live?: boolean;
  profileName?: string;
  personal?: boolean;
  canExport?: boolean;
  marks?: (Mark | null)[];
  pageInfo?: { total: number; page: number; size: number };
  version?: {
    id: string;
    version: number;
    status: string;
    hasHtml: boolean;
    canDelete?: boolean;
    generatedAt: string;
  };
  content?: {
    summary?: { links: number; unresolved: number; pages: number };
    queries?: { text: string; url?: string; groupId?: string | null }[];
    period?: string;
    dateRange?: SearchDateRange;
    mode?: string;
    options?: {
      region?: string;
      interfaceLang?: string;
      resultLanguageFilter?: string;
      searchType?: string;
    };

    diagnostics?: { message: string; queryIndex: number; source: string }[];
    answers?: { text: string; queryIndex: number; source: string }[];
    pages?: {
      queryIndex: number;
      source: string;
      page: number;
      count: number;
    }[];
    entries?: {
      title: string;
      snippet: string;
      display: string;
      url: string | null;
      redirectUrl?: string;
      sources: { source: string; queryIndex: number; page: number }[];
    }[];
  } | null;
};

const labels: Record<string, string> = {
  web: "Веб-поиск",
  news: "Новости",
  ai_mode: "AI Mode",
  scrape: "Scrape",
};

function href(value?: string | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return url.href;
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
  const [report, setReport] = useState<Preview>();
  const [error, setError] = useState("");
  const [queryIndexes, setQueryIndexes] = useState<number[]>([]);
  const [search, setSearch] = useState("");
  const [keyword, setKeyword] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyword(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const queryFilter = queryIndexes.join(",");
  const [size, setSize] = useState(articlePreference);
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(new Set<string>());
  const [actionError, setActionError] = useState("");
  const [deleting, setDeleting] = useState(false);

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

  useEffect(() => {
    let cursor = "";
    let timer: ReturnType<typeof setTimeout>;
    let live = false;
    const controller = new AbortController();
    async function refresh() {
      try {
        const value = await api<Preview>(
          path +
            "?" +
            new URLSearchParams({
              known: cursor,
              page: String(page),
              items: size,
              queries: queryFilter,
              q: keyword,
              watch: "1",
            }),
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const changed = value.cursor !== cursor;
        cursor = value.cursor;
        live = Boolean(value.live);
        setReport((previous) =>
          changed ? value : ({ ...previous, ...value } as Preview),
        );
        setError("");
      } catch (failure) {
        if (!controller.signal.aborted) setError(messageFor(failure));
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(
            () => void refresh(),
            live ? 1200 : size === "all" ? 8000 : 3000,
          );
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, page, size, reload, queryFilter, keyword]);

  const shown = (index: number) =>
    !queryIndexes.length || queryIndexes.includes(index);
  const science = report?.content;
  const reportQueries = science?.queries ?? [];
  function setQuery(index: number, checked: boolean) {
    setQueryIndexes((previous) =>
      checked
        ? [...previous, index].sort((a, b) => a - b)
        : previous.filter((item) => item !== index),
    );
    setPage(1);
  }

  return (
    <section className="panel stack">
      <h2>{title}</h2>
      {report?.profileName && (
        <p className="report-profile-label">
          <strong>Профиль «{report.profileName}»</strong>
          {report.personal === true ? " · Личный отчёт" : " · Общий отчёт"}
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
      {science?.dateRange && (
        <p>Период поиска · {periodLabel(science.period, science.dateRange)}</p>
      )}
      {report?.content?.summary && (
        <p>
          Страниц {report.content.summary.pages} · Ссылок{" "}
          {report.content.summary.links} · Без конечного адреса{" "}
          {report.content.summary.unresolved}
        </p>
      )}
      {science && (
        <div className="stack report-filters">
          <label>
            Поиск по заголовкам и аннотациям
            <input
              type="search"
              value={search}
              maxLength={200}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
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
                {reportQueries.map((query, index) => (
                  <div className="query-row" key={index}>
                    <label>
                      <input
                        type="checkbox"
                        checked={queryIndexes.includes(index)}
                        onChange={(event) =>
                          setQuery(index, event.target.checked)
                        }
                      />
                      <span className="sr-only">
                        Фильтровать по запросу {query.text}
                      </span>
                    </label>
                    <a
                      href={
                        googleSearchUrl(
                          query.text,
                          {
                            ...science.options,
                            period: science.period,
                            dateRange: science.dateRange,
                          },
                          science.mode === "2captcha_scrape"
                            ? "scrape"
                            : science.options?.searchType,
                        ).href
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {query.text}
                    </a>
                  </div>
                ))}
              </div>
            </details>
          )}
          {(queryFilter || keyword) && report?.pageInfo && (
            <p>Совпадений среди статей — {report.pageInfo.total}</p>
          )}
        </div>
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
              setReport(undefined);
            }}
          >
            <option value="25">По 25 на странице</option>
            <option value="50">По 50 на странице</option>
            <option value="100">По 100 на странице</option>
            <option value="all">Показать все статьи</option>
          </select>
        </label>
      )}
      {report?.content?.entries && (
        <ol
          className="report-results"
          start={
            report.pageInfo
              ? (report.pageInfo.page - 1) * report.pageInfo.size + 1
              : 1
          }
        >
          {report.content.entries.map((entry, index) => {
            const target = href(entry.url ?? entry.redirectUrl);
            const receipt = report.marks?.[index];
            const visited =
              receipt?.visited || receipt?.keys.some((key) => pending.has(key));
            return (
              <li key={index}>
                <article className="stack compact">
                  <strong>
                    {target ? (
                      <a
                        href={target}
                        className={visited ? "visited-report-link" : undefined}
                        data-visited={visited || undefined}
                        onClick={() => void mark(receipt)}
                        onAuxClick={(event) => {
                          if (event.button === 1) void mark(receipt);
                        }}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {entry.title || entry.display}
                      </a>
                    ) : (
                      entry.title || entry.display
                    )}
                  </strong>
                  {entry.display && <small>{entry.display}</small>}
                  {entry.redirectUrl && (
                    <small className="muted">
                      Google /goto · ожидает раскрытия
                    </small>
                  )}
                  {entry.snippet && <span>{entry.snippet}</span>}
                  <small>
                    {entry.sources
                      .map((row) =>
                        [
                          labels[row.source] ?? row.source,
                          "стр. " + row.page,
                          report.content?.queries?.[row.queryIndex]?.text,
                        ]
                          .filter(Boolean)
                          .join(" · "),
                      )
                      .join(" / ")}
                  </small>
                </article>
              </li>
            );
          })}
        </ol>
      )}
      {!!report?.pageInfo?.size && (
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
            setReport(undefined);
          }}
        />
      )}
    </section>
  );
}
