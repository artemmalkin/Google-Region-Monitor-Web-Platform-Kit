import { googleSearchUrl } from "../../../packages/core/src/search-url";
import { Pagination, type Page } from "./pagination";
import { ReportLinks } from "./report-links";
import { ReportPreview } from "./report-preview-ui";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, messageFor, write, type ProfileDetail } from "./api";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

export const modeLabels: Record<string, string> = {
  google_api: "Google Search API",
  "2captcha_scrape": "2Captcha Scrape",
  combined: "Оба источника",
};
export const apiLabels: Record<string, string> = {
  web: "Веб-поиск",
  news: "Новости",
  web_news: "Веб-поиск и новости",
  ai_mode: "Google AI Mode",
};
export const taskLabels: Record<string, string> = {
  QUEUED: "В очереди",
  WAITING: "Требуется сверка",
  RUNNING: "Выполняется",
  CANCELLING: "Отменяется",
  COMPLETED: "Завершено",
  COMPLETED_WITH_WARNINGS: "Частичный результат",
  FAILED: "Ошибка",
  CANCELLED: "Отменено",
  RETRY_SCHEDULED: "Ожидает повтора",
};
const reportLabels: Record<string, string> = {
  SUCCESS: "Готов",
  PARTIAL: "Частичный",
  FAILED: "Ошибка",
};

export function PeriodSelect({ value = "day" }: { value?: string }) {
  return (
    <select name="period" defaultValue={value}>
      <option value="hour">За час</option>
      <option value="day">За день</option>
      <option value="week">За неделю</option>
      <option value="month">За месяц</option>
      <option value="year">За год</option>
      <option value="all">За всё время</option>
    </select>
  );
}

type Version = {
  id: string;
  version: number;
  status: string;
  generatedAt: string;
  hasHtml: boolean;
};
type Reports = {
  latest: (Omit<Version, "status"> & { summary?: unknown }) | null;
  versions: Version[];
  nextOffset?: number | null;
};
type Submitted = { taskId: string; status: string; deduplicated: boolean };

export type LaunchDefaults = {
  mode?: string;
  period?: string;
  queries?: { text: string }[];
  options?: {
    region?: string;
    interfaceLang?: string;
    resultLanguageFilter?: string;
    searchType?: string;
    allowedDomains?: string[];
    excludedDomains?: string[];
    pagesPerQuery?: number;
    withAi?: boolean;
  };
};
export function ProfileMonitoring({
  profile,
  onTasks,
  generationOnly = false,
  initial,
}: {
  generationOnly?: boolean;
  initial?: LaunchDefaults;
  profile: ProfileDetail;
  onTasks(): void;
}) {
  const panel = profile.monitoring;
  const [versionOffset, setVersionOffset] = useState(0);
  const [reports, setReports] = useState<Reports>();
  const [loadError, setLoadError] = useState("");
  const [kind, setKind] = useState(
    !panel.canGenerate && panel.canQuickSearch ? "quick" : "personal",
  );
  const quick = kind === "quick";
  const config = profile.config;
  let queryIndex = 0;
  const queryGroups = (
    config.queryGroups?.length
      ? config.queryGroups
      : [{ name: "Запросы профиля", queries: config.queries ?? [] }]
  ).map((group) => ({
    name: group.name,
    items: group.queries.map((text) => ({ index: queryIndex++, text })),
  }));
  const allQueries = queryGroups.flatMap((group) =>
    group.items.filter((item) => item.text.trim()).map((item) => item.index),
  );
  const [selected, setSelected] = useState(() => {
    const previous = new Set(initial?.queries?.map(({ text }) => text));
    const matched = queryGroups.flatMap((group) =>
      group.items
        .filter((item) => previous.has(item.text))
        .map((item) => item.index),
    );
    return new Set(matched.length ? matched : allQueries);
  });
  const start = initial?.options;
  const [previewFields, setPreviewFields] = useState({
    region: start?.region ?? config.region ?? "",
    interfaceLang: start?.interfaceLang ?? config.interfaceLang ?? "",
    resultLangs:
      start?.resultLanguageFilter ??
      (Array.isArray(config.resultLangs)
        ? config.resultLangs.join(", ")
        : (config.resultLangs ?? "")),
    period: initial?.period ?? "day",
    query: "",
  });
  const manualUrl = (query: string) =>
    googleSearchUrl(
      query,
      previewFields,
      mode === "2captcha_scrape" ? "scrape" : searchType,
    ).href;
  function showLinks(event: FormEvent<HTMLFormElement>) {
    const data = new FormData(event.currentTarget);
    setPreviewFields({
      region: String(data.get("region") ?? ""),
      interfaceLang: String(data.get("interfaceLang") ?? ""),
      resultLangs: String(data.get("resultLangs") ?? ""),
      period: String(data.get("period") ?? "day"),
      query: String(data.get("query") ?? "").trim(),
    });
  }
  const [submitted, setSubmitted] = useState<Submitted>();
  const validModes = panel.modes.filter(
    (mode) => mode === "2captcha_scrape" || panel.searchTypes.length > 0,
  );
  const [mode, setMode] = useState(
    initial?.mode && validModes.includes(initial.mode)
      ? initial.mode
      : (validModes[0] ?? ""),
  );
  const [searchType, setSearchType] = useState(
    start?.searchType && panel.searchTypes.includes(start.searchType)
      ? start.searchType
      : (panel.searchTypes[0] ?? "web"),
  );
  const action = useAction();
  const nextRequest = useRef<{ payload: string; key: string } | undefined>(
    undefined,
  );
  const path = "profiles/" + encodeURIComponent(profile.id);

  useEffect(() => {
    if (!panel.canReadReports || generationOnly) return;
    const controller = new AbortController();
    void api<Reports>(path + "/report?offset=" + versionOffset, {
      signal: controller.signal,
    })
      .then(setReports)
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, [path, panel.canReadReports, versionOffset, generationOnly]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const payload = JSON.stringify({
      mode,
      period: fields.get("period"),
      maxPages: Number(fields.get("maxPages")),
      searchType: fields.get("searchType") ?? "web",
      withAi: fields.has("withAi"),
      profileRevision: profile.revision,
      overrides: {
        region: String(fields.get("region") ?? ""),
        interfaceLang: String(fields.get("interfaceLang") ?? ""),
        resultLangs: String(fields.get("resultLangs") ?? ""),
        allowedDomains: String(fields.get("allowedDomains") ?? "")
          .split(/\r?\n/)
          .map((part) => part.trim())
          .filter(Boolean),
        excludedDomains: String(fields.get("excludedDomains") ?? "")
          .split(/\r?\n/)
          .map((part) => part.trim())
          .filter(Boolean),
      },
      ...(quick
        ? { query: fields.get("query") }
        : { queryIndexes: [...selected], forceRefresh: kind === "global" }),
    });
    if (nextRequest.current?.payload !== payload)
      nextRequest.current = { payload, key: crypto.randomUUID() };
    const submission = nextRequest.current;
    void action.run(async () => {
      const result = await api<Submitted>(
        path + (quick ? "/search" : "/generate"),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": submission.key,
          },
          body: payload,
        },
      );
      setSubmitted(result);
      nextRequest.current = undefined;
    });
  }

  if (!panel.canReadReports && !panel.canGenerate && !panel.canQuickSearch)
    return null;
  return (
    <section className="sheet stack" aria-label="Отчёты и генерация">
      {!generationOnly && <h2>Отчёты</h2>}
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      {!generationOnly && panel.canReadReports && reports && (
        <>
          {reports.latest ? (
            <p>
              Последняя успешная версия — {reports.latest.version} ·{" "}
              {dateLabel(reports.latest.generatedAt)}
            </p>
          ) : (
            <p>У этого профиля пока нет успешного отчёта.</p>
          )}
          {reports.versions.length > 0 && (
            <ul className="record-list">
              {reports.versions.map((entry) => (
                <li key={entry.id}>
                  <strong>
                    Версия {entry.version} · {reportLabels[entry.status]}
                  </strong>
                  <time dateTime={entry.generatedAt}>
                    {dateLabel(entry.generatedAt)}
                  </time>
                  <ReportLinks
                    id={entry.id}
                    hasHtml={entry.hasHtml}
                    canExport={panel.canExport}
                    status={entry.status}
                  />
                </li>
              ))}
            </ul>
          )}
          <Pagination
            offset={versionOffset}
            nextOffset={reports.nextOffset ?? null}
            onChange={setVersionOffset}
          />
        </>
      )}
      {(panel.canGenerate || panel.canQuickSearch) && validModes.length > 0 && (
        <form className="stack" onSubmit={submit} onChange={showLinks}>
          <h3>Запустить отчёт</h3>
          <label>
            Тип запуска
            <select
              value={kind}
              onChange={(event) => {
                setKind(event.target.value);
                setPreviewFields((previous) => ({ ...previous, query: "" }));
                setSubmitted(undefined);
              }}
            >
              {panel.canGenerate && (
                <option value="personal">Мой отчёт по профилю</option>
              )}
              {panel.canQuickSearch && (
                <option value="quick">Мой новый запрос</option>
              )}
              {panel.canGenerate &&
                panel.canForceRefresh &&
                profile.visibility === "SHARED" && (
                  <option value="global">Обновить общий отчёт для всех</option>
                )}
            </select>
          </label>
          {kind === "global" ? (
            <p>
              Результат появится во вкладке «Отчёты» у пользователей с доступом
              к профилю.
            </p>
          ) : (
            <p>
              Результат появится во вкладке «Мои отчёты». Его также смогут
              открыть пользователи с правом просмотра чужих отчётов.
            </p>
          )}
          {quick && (
            <>
              <label>
                Поисковый запрос
                <textarea name="query" maxLength={2048} required />
              </label>
              {previewFields.query && (
                <a
                  href={manualUrl(previewFields.query)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Проверить запрос в Google
                </a>
              )}
            </>
          )}
          <p className="muted">
            {panel.collectorEnabled
              ? "Worker возьмёт задание из очереди."
              : "Задание останется в очереди до включения сбора."}
          </p>
          <div className="field-grid">
            <label>
              Источник
              <select
                name="mode"
                value={mode}
                onChange={(event) => setMode(event.target.value)}
              >
                {validModes.map((item) => (
                  <option key={item} value={item}>
                    {modeLabels[item]}
                  </option>
                ))}
              </select>
            </label>
            {mode !== "2captcha_scrape" && (
              <label>
                Тип поиска
                <select
                  name="searchType"
                  value={searchType}
                  onChange={(event) => setSearchType(event.target.value)}
                >
                  {panel.searchTypes.map((item) => (
                    <option key={item} value={item}>
                      {apiLabels[item]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Период
              <PeriodSelect value={initial?.period} />
            </label>
            <label>
              Страниц
              <input
                name="maxPages"
                type="number"
                min={1}
                max={10}
                defaultValue={start?.pagesPerQuery ?? 1}
                required
              />
            </label>
          </div>
          <div className="field-grid">
            <label>
              Регион (код страны)
              <input
                name="region"
                defaultValue={start?.region ?? config.region}
                placeholder="RU"
                maxLength={2}
                pattern="[A-Za-z]{2}"
              />
            </label>
            <label>
              Язык интерфейса
              <input
                name="interfaceLang"
                defaultValue={start?.interfaceLang ?? config.interfaceLang}
                placeholder="ru"
                maxLength={35}
              />
            </label>
            <label>
              Языки результатов
              <input
                name="resultLangs"
                defaultValue={previewFields.resultLangs}
                placeholder="ru, en"
                maxLength={2000}
              />
            </label>
          </div>
          <details>
            <summary>Доменные фильтры</summary>
            <div className="field-grid">
              <label>
                Разрешённые домены, по одному на строку
                <textarea
                  name="allowedDomains"
                  defaultValue={(
                    start?.allowedDomains ?? config.allowedDomains
                  )?.join("\n")}
                />
              </label>
              <label>
                Исключённые домены, по одному на строку
                <textarea
                  name="excludedDomains"
                  defaultValue={(
                    start?.excludedDomains ?? config.excludedDomains
                  )?.join("\n")}
                />
              </label>
            </div>
          </details>
          {!quick && (
            <fieldset className="stack query-launch">
              <legend>Запросы для отчёта</legend>
              <div className="actions">
                <button
                  type="button"
                  className="outline"
                  onClick={() => setSelected(new Set(allQueries))}
                >
                  Выбрать все
                </button>
                <button
                  type="button"
                  className="outline"
                  onClick={() => setSelected(new Set())}
                >
                  Снять выделение
                </button>
                <span>
                  Выбрано {selected.size} из {allQueries.length}
                </span>
              </div>
              {queryGroups.map((group, index) => (
                <div className="stack compact" key={index}>
                  <strong>{group.name}</strong>
                  {group.items
                    .filter((item) => item.text.trim())
                    .map((item) => (
                      <div className="query-row" key={item.index}>
                        <label>
                          <input
                            type="checkbox"
                            checked={selected.has(item.index)}
                            onChange={(event) => {
                              const checked = event.target.checked;
                              setSelected((current) => {
                                const next = new Set(current);
                                if (checked) next.add(item.index);
                                else next.delete(item.index);
                                return next;
                              });
                            }}
                          />
                          <span className="sr-only">
                            Включить запрос {item.text}
                          </span>
                        </label>
                        <a
                          href={manualUrl(item.text)}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {item.text}
                        </a>
                      </div>
                    ))}
                </div>
              ))}
            </fieldset>
          )}
          {panel.withAi &&
            mode !== "2captcha_scrape" &&
            ["web", "web_news"].includes(searchType) && (
              <div className="check-list">
                <label>
                  <input
                    type="checkbox"
                    name="withAi"
                    defaultChecked={start?.withAi}
                  />
                  Включить AI Overview для Web
                </label>
              </div>
            )}
          <button disabled={action.busy || (!quick && !selected.size)}>
            Поставить в очередь
          </button>
        </form>
      )}
      {submitted && (
        <div className="actions">
          <span role="status">
            {submitted.deduplicated
              ? "Задание уже есть в очереди."
              : "Задание добавлено."}
          </span>
          <button className="outline" onClick={onTasks}>
            Открыть задания
          </button>
        </div>
      )}
    </section>
  );
}

type Task = {
  id: string;
  status: string;
  type: string;
  createdAt: string;
  attemptNo: number;
  profileRevision: number;
  canCancel: boolean;
  canReadReport: boolean;
  canExportReport: boolean;
  canRetry: boolean;
  profile: { name: string };
  reportVersion?: { id: string; status: string };
};

type History = {
  items: (Version & {
    profileName: string;
    private: boolean;
    canExport: boolean;
    canDelete: boolean;
  })[];
  nextOffset: number | null;
};

export function ReportHistory({
  scope = "global",
  owner,
}: {
  scope?: "global" | "own" | "user";
  owner?: string;
}) {
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<History>();
  const [error, setError] = useState("");
  const [historyRevision, setHistoryRevision] = useState(0);

  async function remove(id: string) {
    if (
      !window.confirm(
        "Удалить эту версию отчёта? Содержимое версии будет удалено.",
      )
    )
      return;
    try {
      await api("reports/" + id, { method: "DELETE" });
      setHistoryRevision((value) => value + 1);
    } catch (failure) {
      setError(messageFor(failure));
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void api<History>(
      "reports?" +
        new URLSearchParams({
          offset: String(offset),
          scope,
          ...(owner && { owner }),
        }),
      { signal: controller.signal },
    )
      .then((items) => {
        if (!controller.signal.aborted) setData(items);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [offset, historyRevision, scope, owner]);
  function changePage(next: number) {
    setData(undefined);
    setError("");
    setOffset(next);
  }
  return (
    <main className="catalog">
      {scope === "global" && <h1>История общих отчётов</h1>}
      <section className="panel stack">
        <ErrorNotice>{error}</ErrorNotice>
        {!data && !error && <p role="status">Загружаем историю…</p>}
        {data?.items.length === 0 && <p>Доступных отчётов пока нет.</p>}
        <ul className="record-list">
          {data?.items.map((entry) => (
            <li key={entry.id}>
              <div className="stack compact">
                <strong>{entry.profileName}</strong>
                <span>
                  {entry.private ? "Личный отчёт" : "Общий отчёт"} · версия{" "}
                  {entry.version} · {reportLabels[entry.status]}
                </span>
                <time dateTime={entry.generatedAt}>
                  {dateLabel(entry.generatedAt)}
                </time>
              </div>
              <ReportLinks {...entry} />
              {entry.canDelete && (
                <button
                  className="outline"
                  type="button"
                  onClick={() => void remove(entry.id)}
                >
                  Удалить версию отчёта
                </button>
              )}
            </li>
          ))}
        </ul>
        <Pagination
          offset={offset}
          nextOffset={data?.nextOffset ?? null}
          onChange={changePage}
        />
      </section>
    </main>
  );
}

export function Tasks() {
  const [tasks, setTasks] = useState<Page<Task>>();
  const [taskOffset, setTaskOffset] = useState(0);
  const [opened, setOpened] = useState<Task>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const action = useAction();
  const retries = useRef(new Map<string, string>());
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void api<Page<Task>>("tasks?offset=" + taskOffset, {
        signal: controller.signal,
      })
        .then((items) => {
          setTasks(items);
          setError("");
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setError(messageFor(failure));
        });
    load();
    const timer = setInterval(load, 5000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [refresh, taskOffset]);

  return (
    <main className="catalog">
      <div className="page-heading">
        <h1>Задания</h1>
        <button className="outline" onClick={() => setRefresh((v) => v + 1)}>
          Обновить
        </button>
      </div>
      {opened && (
        <div className="stack">
          <button className="outline" onClick={() => setOpened(undefined)}>
            Закрыть отчёт задания
          </button>
          <ReportPreview
            key={opened.id}
            title={opened.profile.name}
            path={"tasks/" + opened.id + "/report-preview"}
            canExport={opened.canExportReport}
          />
        </div>
      )}
      <section className="panel stack">
        <ErrorNotice>{error || action.error}</ErrorNotice>
        <p role="status">{message}</p>
        {tasks?.items.length === 0 && <p>У вас пока нет доступных заданий.</p>}
        <ul className="record-list">
          {tasks?.items.map((task) => (
            <li key={task.id}>
              <div className="stack compact">
                <strong>{task.profile.name}</strong>
                <span>
                  {taskLabels[task.status] ?? task.status} · ревизия профиля{" "}
                  {task.profileRevision} · {dateLabel(task.createdAt)}
                </span>
                {(task.type === "CUSTOM_QUERY" ||
                  task.type === "USER_REPORT") && (
                  <span className="muted">Личный отчёт</span>
                )}
                {task.type === "SCHEDULED_REPORT" && (
                  <span className="muted">Запуск по расписанию</span>
                )}
              </div>
              {task.canReadReport &&
                (task.status === "RUNNING" ||
                  task.reportVersion?.status === "SUCCESS" ||
                  task.reportVersion?.status === "PARTIAL") && (
                  <button className="outline" onClick={() => setOpened(task)}>
                    Посмотреть отчёт задания
                  </button>
                )}
              {task.canRetry && (
                <button
                  className="outline"
                  type="button"
                  disabled={action.busy}
                  onClick={() => {
                    const key =
                      retries.current.get(task.id) ?? crypto.randomUUID();
                    retries.current.set(task.id, key);
                    void action.run(async () => {
                      const receipt = await api<Submitted>(
                        "tasks/" + task.id + "/retry",
                        {
                          method: "POST",
                          headers: { "Idempotency-Key": key },
                        },
                      );
                      setMessage(
                        receipt.deduplicated
                          ? "Задание уже есть в очереди."
                          : "Повтор поставлен в очередь.",
                      );
                      retries.current.delete(task.id);
                      setRefresh((v) => v + 1);
                    });
                  }}
                >
                  Повторить задание
                </button>
              )}
              {task.canCancel &&
                ["QUEUED", "WAITING", "RUNNING", "RETRY_SCHEDULED"].includes(
                  task.status,
                ) && (
                  <button
                    type="button"
                    className="outline"
                    disabled={action.busy}
                    onClick={() => {
                      if (!window.confirm("Отменить это задание?")) return;
                      void action.run(async () => {
                        const state = await write<{ status: string }>(
                          "tasks/" + task.id + "/cancel",
                          "POST",
                        );
                        setMessage(taskLabels[state.status] ?? state.status);
                        setRefresh((v) => v + 1);
                      });
                    }}
                  >
                    Отменить
                  </button>
                )}
            </li>
          ))}
        </ul>
        <Pagination
          offset={taskOffset}
          nextOffset={tasks?.nextOffset ?? null}
          onChange={setTaskOffset}
        />
      </section>
    </main>
  );
}
