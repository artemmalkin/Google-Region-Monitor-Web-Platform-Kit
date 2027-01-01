import {
  RegionSelect,
  InterfaceLanguageSelect,
  ResultLanguages,
} from "./profile-choices";
import {
  yesterdayTodayRange,
  type GoogleSearchSettings,
  type SearchDateRange,
} from "../../../packages/core/src/search-url";
import { Pagination, type Page } from "./pagination";
import { SearchQueryLink } from "./search-query-link";
import { SearchPeriod, readPeriod } from "./search-period";
import { ReportLinks } from "./report-links";
import { ReportPreview } from "./report-preview-ui";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api, messageFor, write, type ProfileDetail } from "./api";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

export const modeLabels: Record<string, string> = {
  google_api: "Google Search API · 2Captcha",
  "2captcha_scrape": "Scrape · 2Captcha",
  combined: "Оба источника",
};
export const apiLabels: Record<string, string> = {
  web: "Веб-поиск",
  news: "Новости Google · 2Captcha News",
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

type Version = {
  id: string;
  version: number;
  status: string;
  generatedAt: string;
  hasHtml: boolean;
};
type Submitted = { taskId: string; status: string; deduplicated: boolean };

export type LaunchDefaults = {
  profileRevision?: number;
  mode?: string;
  period?: string;
  dateRange?: SearchDateRange;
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

export function launchForProfile(
  initial: LaunchDefaults | undefined,
  revision: number,
): LaunchDefaults | undefined {
  if (!initial) return undefined;
  const { mode, period, options } = initial;
  const dateRange =
    period === "custom" ? yesterdayTodayRange(new Date()) : undefined;
  if (initial.profileRevision === revision) return { ...initial, dateRange };
  // Keep the search shape while picking profile settings from the published revision.
  return {
    mode,
    period,
    dateRange,
    options: {
      searchType: options?.searchType,
      pagesPerQuery: options?.pagesPerQuery,
      withAi: options?.withAi,
    },
  };
}

export function ProfileMonitoring({
  profile,
  shared = false,
  supplemental = false,
  internal = false,
  initial,
  onSubmitted,
  onSearchChange,
}: {
  shared?: boolean;
  supplemental?: boolean;
  internal?: boolean;
  initial?: LaunchDefaults;
  profile: ProfileDetail;
  onSubmitted?(): void;
  onSearchChange?(settings: GoogleSearchSettings): void;
}) {
  const panel = profile.monitoring;
  const [submitted, setSubmitted] = useState<Submitted>();
  const [kind, setKind] = useState(
    !shared && panel.canQuickSearch ? "quick" : "personal",
  );
  const quick = kind === "quick" && (!shared || supplemental);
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
    allowedDomains: start?.allowedDomains ?? config.allowedDomains ?? [],
    excludedDomains: start?.excludedDomains ?? config.excludedDomains ?? [],
    period: initial?.period ?? "day",
    dateRange: initial?.dateRange,
    query: "",
  });
  const readLines = (data: FormData, name: string) =>
    String(data.get(name) ?? "")
      .split(/\r?\n/)
      .map((part) => part.trim())
      .filter(Boolean);

  function showLinks(event: FormEvent<HTMLFormElement>) {
    if (
      (event.target as HTMLElement).closest(
        ".language-picker, .interface-language-picker, .search-period",
      )
    )
      return;
    const data = new FormData(event.currentTarget);
    const period = readPeriod(data);
    setPreviewFields({
      region: String(data.get("region") ?? ""),
      interfaceLang: String(data.get("interfaceLang") ?? ""),
      resultLangs: String(data.get("resultLangs") ?? ""),
      allowedDomains: readLines(data, "allowedDomains"),
      excludedDomains: readLines(data, "excludedDomains"),
      period: period.period,
      dateRange: period.dateRange,
      query: String(data.get("query") ?? "").trim(),
    });
  }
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
  const search = useMemo(
    () => ({ ...previewFields, mode, searchType }),
    [previewFields, mode, searchType],
  );
  useEffect(() => onSearchChange?.(search), [onSearchChange, search]);
  const action = useAction();
  const nextRequest = useRef<{ payload: string; key: string } | undefined>(
    undefined,
  );
  const path = "profiles/" + encodeURIComponent(profile.id);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const media = fields.get("mediaRegionality");
    const queryOptions = {
      ...readPeriod(fields),
      profileRevision: profile.revision,
      ...(quick
        ? supplemental
          ? { queries: readLines(fields, "query") }
          : { query: fields.get("query") }
        : { queryIndexes: [...selected] }),
    };
    const payload = JSON.stringify(
      internal
        ? queryOptions
        : {
            ...queryOptions,
            mode,
            maxPages: Number(fields.get("maxPages")),
            searchType: fields.get("searchType") ?? "web",
            withAi: fields.has("withAi"),
            ...(media === "on" || media === "off"
              ? { mediaRegionality: media === "on" }
              : {}),
            overrides: {
              region: String(fields.get("region") ?? ""),
              interfaceLang: String(fields.get("interfaceLang") ?? ""),
              resultLangs: String(fields.get("resultLangs") ?? ""),
              allowedDomains: readLines(fields, "allowedDomains"),
              excludedDomains: readLines(fields, "excludedDomains"),
            },
            ...(!quick && !supplemental && { forceRefresh: shared }),
          },
    );
    if (nextRequest.current?.payload !== payload)
      nextRequest.current = { payload, key: crypto.randomUUID() };
    const submission = nextRequest.current;
    void action.run(async () => {
      const result = await api<Submitted>(
        path +
          (internal
            ? "/internal-report"
            : supplemental
              ? "/supplement"
              : quick
                ? "/search"
                : "/generate"),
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
      onSubmitted?.();
    });
  }

  const available = internal
    ? panel.canReadReports && (panel.canGenerate || panel.canQuickSearch)
    : validModes.length > 0 &&
      (shared
        ? panel.canGenerate &&
          panel.canForceRefresh &&
          profile.visibility === "SHARED"
        : panel.canGenerate || panel.canQuickSearch);
  if (!available) return null;
  return (
    <section className="panel stack report-launch">
      <ErrorNotice>{action.error}</ErrorNotice>
      <form className="stack" onSubmit={submit} onChange={showLinks}>
        <h2>
          {internal
            ? "Внутренний отчёт"
            : supplemental
              ? "Дополняющий запуск общего отчёта"
              : shared
                ? "Обновление общего отчёта"
                : "Отчёт по моему запросу"}
        </h2>
        <p className="muted">
          {internal
            ? "Поиск по сохранённым отчётам профиля и RSS-кэшу. Результат появится в разделе «Мои запросы»."
            : supplemental
              ? "Новые статьи из выбранных запросов добавятся в последний общий отчёт профиля."
              : shared
                ? "После завершения новый отчёт станет доступен всем, у кого есть доступ к профилю."
                : "Статус и результат появятся в разделе «Мои запросы» этого профиля."}
        </p>
        {(!shared || supplemental) &&
          panel.canGenerate &&
          panel.canQuickSearch && (
            <label>
              Тип запроса
              <select
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value);
                  setPreviewFields((previous) => ({ ...previous, query: "" }));
                  setSubmitted(undefined);
                }}
              >
                <option value="quick">
                  {supplemental ? "Свои запросы" : "Своё ключевое слово"}
                </option>
                <option value="personal">Выбрать запросы профиля</option>
              </select>
            </label>
          )}
        {quick && (
          <>
            <label>
              {supplemental
                ? "Свои запросы, по одному на строку"
                : "Ключевое слово или фраза"}
              <textarea
                name="query"
                rows={supplemental ? 4 : 2}
                maxLength={supplemental ? 20_000 : 2048}
                required
              />
            </label>
            {!internal &&
              previewFields.query &&
              (supplemental
                ? previewFields.query
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean)
                : [previewFields.query]
              ).map((query, index) => (
                <SearchQueryLink
                  key={index}
                  query={query}
                  label={supplemental ? query : "Проверить запрос в Google"}
                  settings={search}
                />
              ))}
          </>
        )}
        {!internal && (
          <p className="muted">
            {panel.collectorEnabled
              ? "Worker возьмёт задание из очереди."
              : "Задание останется в очереди до включения сбора."}
          </p>
        )}
        <div className="field-grid">
          <SearchPeriod
            value={initial?.period}
            dates={initial?.dateRange}
            onValue={({ period, dateRange }) =>
              setPreviewFields((previous) => ({
                ...previous,
                period,
                dateRange,
              }))
            }
          />
          {!internal && (
            <ResultLanguages
              value={start?.resultLanguageFilter ?? config.resultLangs}
              onValue={(resultLangs) =>
                setPreviewFields((previous) => ({ ...previous, resultLangs }))
              }
            />
          )}
        </div>
        {!internal && (
          <fieldset className="stack report-provider">
            <legend>Источник и параметры сбора</legend>
            <div className="field-grid">
              <label>
                Источник · 2Captcha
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
                Страниц на запрос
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
              <RegionSelect value={start?.region ?? config.region} />
              <InterfaceLanguageSelect
                value={start?.interfaceLang ?? config.interfaceLang}
                onValue={(interfaceLang) =>
                  setPreviewFields((previous) => ({
                    ...previous,
                    interfaceLang,
                  }))
                }
              />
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
          </fieldset>
        )}
        {!internal && panel.canClassifyMedia && (
          <label>
            Региональность СМИ
            <select name="mediaRegionality">
              <option value="default">По общей настройке</option>
              <option value="on">Определять для этого отчёта</option>
              <option value="off">Выключить для этого отчёта</option>
            </select>
          </label>
        )}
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
                      {internal ? (
                        <span>{item.text}</span>
                      ) : (
                        <SearchQueryLink query={item.text} settings={search} />
                      )}
                    </div>
                  ))}
              </div>
            ))}
          </fieldset>
        )}
        <div className="actions">
          <button disabled={action.busy || (!quick && !selected.size)}>
            {internal
              ? "Составить внутренний отчёт"
              : supplemental
                ? "Запустить дополнение"
                : shared
                  ? "Обновить общий отчёт"
                  : "Сформировать отчёт"}
          </button>
        </div>
      </form>
      {submitted && (
        <p role="status">
          {submitted.deduplicated
            ? "Задание уже есть в очереди."
            : "Задание добавлено."}
        </p>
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
                {task.type === "INTERNAL_REPORT" && (
                  <span className="muted">Внутренний отчёт</span>
                )}
                {task.type === "SCHEDULED_REPORT" && (
                  <span className="muted">Запуск по расписанию</span>
                )}
                {task.type === "SUPPLEMENTAL_REPORT" && (
                  <span className="muted">
                    Дополняющий запуск по расписанию
                  </span>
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
                [
                  "QUEUED",
                  "WAITING",
                  "RUNNING",
                  "RETRY_SCHEDULED",
                  "CANCELLING",
                ].includes(task.status) && (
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
                    {task.status === "CANCELLING"
                      ? "Завершить отмену"
                      : "Отменить"}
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
