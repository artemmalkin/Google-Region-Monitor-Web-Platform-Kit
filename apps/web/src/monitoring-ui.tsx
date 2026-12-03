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
};
type Submitted = { taskId: string; status: string; deduplicated: boolean };

export function ProfileMonitoring({
  profile,
  onTasks,
}: {
  profile: ProfileDetail;
  onTasks(): void;
}) {
  const panel = profile.monitoring;
  const [reports, setReports] = useState<Reports>();
  const [loadError, setLoadError] = useState("");
  const [submitted, setSubmitted] = useState<Submitted>();
  const validModes = panel.modes.filter(
    (mode) => mode === "2captcha_scrape" || panel.searchTypes.length > 0,
  );
  const [mode, setMode] = useState(validModes[0] ?? "");
  const [searchType, setSearchType] = useState(panel.searchTypes[0] ?? "web");
  const action = useAction();
  const nextRequest = useRef<{ payload: string; key: string } | undefined>(
    undefined,
  );
  const path = "profiles/" + encodeURIComponent(profile.id);

  useEffect(() => {
    if (!panel.canReadReports) return;
    const controller = new AbortController();
    void api<Reports>(path + "/report", { signal: controller.signal })
      .then(setReports)
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, [path, panel.canReadReports]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const payload = JSON.stringify({
      mode,
      period: fields.get("period"),
      maxPages: Number(fields.get("maxPages")),
      searchType: fields.get("searchType") ?? "web",
      withAi: fields.has("withAi"),
      groupIds: fields.getAll("groupIds"),
      forceRefresh: fields.has("forceRefresh"),
    });
    if (nextRequest.current?.payload !== payload)
      nextRequest.current = { payload, key: crypto.randomUUID() };
    const submission = nextRequest.current;
    void action.run(async () => {
      const result = await api<Submitted>(path + "/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": submission.key,
        },
        body: payload,
      });
      setSubmitted(result);
      nextRequest.current = undefined;
    });
  }

  if (!panel.canReadReports && !panel.canGenerate) return null;
  return (
    <section className="sheet stack" aria-label="Отчёты и генерация">
      <h2>Отчёты</h2>
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      {panel.canReadReports && reports && (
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
                  {entry.hasHtml && (
                    <div className="actions">
                      <a
                        href={
                          "/api/v1/" +
                          path +
                          "/report/" +
                          entry.version +
                          "/html"
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Открыть отчёт
                      </a>
                      <a
                        href={
                          "/api/v1/" +
                          path +
                          "/report/" +
                          entry.version +
                          "/html?download=1"
                        }
                      >
                        Скачать HTML
                      </a>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {panel.canGenerate && validModes.length > 0 && (
        <form className="stack" onSubmit={submit}>
          <h3>Запросить генерацию</h3>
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
              <PeriodSelect />
            </label>
            <label>
              Страниц
              <input
                name="maxPages"
                type="number"
                min={1}
                max={10}
                defaultValue={1}
                required
              />
            </label>
          </div>
          {(profile.config.queryGroups ?? []).length > 0 && (
            <fieldset className="check-list">
              <legend>Группы запросов</legend>
              <span className="muted">
                Если ничего не выбрано, используются все группы.
              </span>
              {profile.config.queryGroups?.map((group, index) => (
                <label key={index}>
                  <input
                    type="checkbox"
                    name="groupIds"
                    value={group.id || "group-" + (index + 1)}
                  />
                  {group.name}
                </label>
              ))}
            </fieldset>
          )}
          {panel.withAi &&
            mode !== "2captcha_scrape" &&
            ["web", "web_news"].includes(searchType) && (
              <div className="check-list">
                <label>
                  <input type="checkbox" name="withAi" />
                  Включить AI Overview для Web
                </label>
              </div>
            )}
          {panel.canForceRefresh && (
            <div className="check-list">
              <label>
                <input type="checkbox" name="forceRefresh" />
                Запросить принудительное обновление
              </label>
            </div>
          )}
          <button disabled={action.busy}>Поставить в очередь</button>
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
  canRetry: boolean;
  profile: { name: string };
};

export function Tasks() {
  const [tasks, setTasks] = useState<Task[]>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const action = useAction();
  const retries = useRef(new Map<string, string>());
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void api<Task[]>("tasks", { signal: controller.signal })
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
  }, [refresh]);

  return (
    <main className="catalog">
      <div className="page-heading">
        <h1>Задания</h1>
        <button className="outline" onClick={() => setRefresh((v) => v + 1)}>
          Обновить
        </button>
      </div>
      <section className="panel stack">
        <ErrorNotice>{error || action.error}</ErrorNotice>
        <p role="status">{message}</p>
        {tasks?.length === 0 && <p>У вас пока нет доступных заданий.</p>}
        <ul className="record-list">
          {tasks?.map((task) => (
            <li key={task.id}>
              <div className="stack compact">
                <strong>{task.profile.name}</strong>
                <span>
                  {taskLabels[task.status] ?? task.status} · ревизия профиля{" "}
                  {task.profileRevision} · {dateLabel(task.createdAt)}
                </span>
                {task.type === "SCHEDULED_REPORT" && (
                  <span className="muted">Запуск по расписанию</span>
                )}
              </div>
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
      </section>
    </main>
  );
}
