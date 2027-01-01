import { useEffect, useState } from "react";
import { api, messageFor, write } from "./api";
import { Pagination, type Page } from "./pagination";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

const actions: Record<string, string> = {
  pulse: "Связь с сайтом",
  history_request: "Запрос к истории ссылок",
  rss_pulse: "Загрузка RSS через расширение",
  goto_complete: "Приём результата GOTO",
  connection: "Подключение",
  permissions: "Разрешения браузера",
  scripts: "Подготовка скриптов на страницах",
  history: "Проверка ссылок",
  history_display: "Отображение отметок истории",
  goto: "Раскрытие ссылки GOTO",
  goto_submit: "Отправка результата GOTO",
  tracking: "Очистка меток ChatGPT",
  update: "Проверка обновления",
  disconnect: "Отключение",
};

const reasons: Record<string, string> = {
  network: "Сетевая ошибка",
  timeout: "Истекло время ожидания",
  http: "Сервер отклонил запрос",
  bad_response: "Неожиданный ответ сервера",
  browser_error: "Ошибка браузера",
  no_permission: "Нет доступа к сайтам",
  no_history_access: "Ключу недоступна история ссылок",
  no_destination: "Конечный адрес не найден",
  busy: "Расширение уже обрабатывает другую ссылку",
};

type Event = {
  id: number;
  action: string;
  source: "browser" | "server";
  error: boolean;
  reason: string | null;
  statusCode: number | null;
  durationMs: number | null;
  count: number | null;
  matched: number | null;
  version: string | null;
  occurredAt: string;
};
type Log = Page<Event> & { enabled: boolean; retentionDays: number };

export function CompanionLogs({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState<Log>();
  const [offset, setOffset] = useState(0);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const path = "admin/users/" + userId + "/companion-logs";

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await api<Log>(
          path + "?offset=" + offset + "&errors=" + (onlyErrors ? "1" : "0"),
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setLog(result);
          setLoadError("");
        }
      } catch (failure) {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      } finally {
        if (!offset && !controller.signal.aborted)
          timer = setTimeout(load, 5000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, path, offset, onlyErrors, revision]);

  function toggle() {
    if (!log) return;
    void action.run(async () => {
      const { enabled } = await write<{ enabled: boolean }>(path, "PUT", {
        enabled: !log.enabled,
      });
      setLog((current) => current && { ...current, enabled });
      setOffset(0);
      setRevision((value) => value + 1);
    });
  }

  return (
    <details
      className="panel stack"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Журнал расширения</summary>
      {open && (
        <>
          <ErrorNotice>{loadError || action.error}</ErrorNotice>
          {!log && !loadError && <p role="status">Загружаем журнал…</p>}
          {log && (
            <>
              <p>
                {log.enabled ? "Запись включена." : "Запись выключена."} События
                хранятся {log.retentionDays} дней.
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="outline"
                  disabled={action.busy}
                  onClick={toggle}
                >
                  {log.enabled
                    ? "Выключить журналирование"
                    : "Включить журналирование"}
                </button>
                <label>
                  <input
                    type="checkbox"
                    checked={onlyErrors}
                    onChange={(event) => {
                      setOffset(0);
                      setOnlyErrors(event.target.checked);
                    }}
                  />
                  Только ошибки
                </label>
              </div>
              {!log.items.length && (
                <p>{onlyErrors ? "Ошибок пока нет." : "Событий пока нет."}</p>
              )}
              <ul className="record-list">
                {log.items.map((row) => (
                  <li key={row.id}>
                    <div className="stack compact">
                      <strong>
                        {actions[row.action] ?? row.action}
                        {row.error ? " · Ошибка" : ""}
                      </strong>
                      <span>
                        {dateLabel(row.occurredAt, "medium")} ·{" "}
                        {row.source === "browser" ? "Расширение" : "Сервер"}
                        {row.version && " · " + row.version}
                        {row.statusCode && " · HTTP " + row.statusCode}
                        {row.durationMs !== null &&
                          " · " + row.durationMs + " мс"}
                      </span>
                      {row.reason && <span>{reasons[row.reason]}</span>}
                      {row.count !== null && (
                        <span>
                          Ссылок — {row.count}
                          {row.matched !== null &&
                            " · Совпадений — " + row.matched}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <Pagination
                offset={offset}
                nextOffset={log.nextOffset}
                onChange={setOffset}
              />
            </>
          )}
        </>
      )}
    </details>
  );
}
