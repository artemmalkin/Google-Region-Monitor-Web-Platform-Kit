import { useEffect, useState } from "react";
import { api, messageFor } from "./api";
import { ReportLinks } from "./report-links";
import { dateLabel, ErrorNotice } from "./security-ui";

type Preview = {
  cursor: string;
  live?: boolean;
  version?: {
    id: string;
    version: number;
    status: string;
    hasHtml: boolean;
    generatedAt: string;
  };
  content?: {
    summary?: { links: number; unresolved: number; pages: number };
    queries?: { text: string }[];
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
}: {
  title: string;
  path: string;
  canExport: boolean;
}) {
  const [report, setReport] = useState<Preview>();
  const [error, setError] = useState("");
  useEffect(() => {
    let cursor = "";
    let timer: ReturnType<typeof setTimeout>;
    let live = false;
    const controller = new AbortController();
    async function refresh() {
      try {
        const value = await api<Preview>(
          path + "?known=" + encodeURIComponent(cursor),
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (value.cursor !== cursor) {
          cursor = value.cursor;
          live = Boolean(value.live);
          setReport(value);
        }
        setError("");
      } catch (failure) {
        if (!controller.signal.aborted) setError(messageFor(failure));
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => void refresh(), live ? 1200 : 2500);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path]);

  return (
    <section className="panel stack">
      <h2>{title}</h2>
      <ErrorNotice>{error}</ErrorNotice>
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
          <ReportLinks {...report.version} canExport={canExport} />
        </>
      )}
      {report?.content?.summary && (
        <p>
          Страниц {report.content.summary.pages} · Ссылок{" "}
          {report.content.summary.links} · Без конечного адреса{" "}
          {report.content.summary.unresolved}
        </p>
      )}
      {!!report?.content?.diagnostics?.length && (
        <details>
          <summary>
            Предупреждения · {report.content.diagnostics.length}
          </summary>
          <ul>
            {report.content.diagnostics.map((item, index) => (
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
            {report.content.answers.map((item, index) => (
              <li key={index}>{item.text}</li>
            ))}
          </ul>
        </details>
      )}
      {!!report?.content?.pages?.length && (
        <details>
          <summary>Статистика страниц</summary>
          <ul>
            {report.content.pages.map((item, index) => (
              <li key={index}>
                {report.content?.queries?.[item.queryIndex]?.text} ·{" "}
                {labels[item.source] ?? item.source} · стр. {item.page} · ссылок{" "}
                {item.count}
              </li>
            ))}
          </ul>
        </details>
      )}
      {report?.content?.entries && (
        <ol className="report-results">
          {report.content.entries.map((entry, index) => {
            const target = href(entry.url ?? entry.redirectUrl);
            return (
              <li key={index}>
                <article className="stack compact">
                  <strong>
                    {target ? (
                      <a
                        href={target}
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
                      {report.live
                        ? "Google /goto · адрес уточняется"
                        : "Google /goto · адрес не подтверждён"}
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
    </section>
  );
}
