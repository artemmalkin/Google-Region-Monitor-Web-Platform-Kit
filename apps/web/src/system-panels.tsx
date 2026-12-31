import { useEffect, useState, type ReactNode } from "react";
import { api, messageFor } from "./api";
import { Pagination, type Page } from "./pagination";
import { dateLabel, ErrorNotice } from "./security-ui";
import { useSessionSelection } from "./session-selection";

export function systemDate(value?: string | null) {
  return value ? dateLabel(value, "medium") : "—";
}

export function useSnapshot<T>(path: string | null, interval = 0) {
  const [snapshot, setSnapshot] = useState<{
    path: string;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      if (!path) return;
      try {
        const data = await api<T>(path, { signal: controller.signal });
        if (!controller.signal.aborted) setSnapshot({ path, data });
      } catch (failure) {
        if (!controller.signal.aborted) {
          setSnapshot((previous) => ({
            path,
            data: previous?.path === path ? previous.data : undefined,
            error: messageFor(failure),
          }));
        }
      } finally {
        if (interval && !controller.signal.aborted)
          timer = setTimeout(read, interval);
      }
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, interval]);
  return snapshot?.path === path ? snapshot : undefined;
}

function Panel({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  const [selected, select] = useSessionSelection("monitor." + id, "closed", [
    "open",
    "closed",
  ]);
  const open = selected === "open";
  return (
    <details
      className="panel stack system-panel"
      open={open}
      onToggle={(event) => select(event.currentTarget.open ? "open" : "closed")}
    >
      <summary>{title}</summary>
      {open && children}
    </details>
  );
}

function Metrics({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="field-grid system-metrics">
      {items.map(([label, content]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{content ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

type Memory = { rss: number; heapUsed: number; heapTotal: number };
function heapSize(memory?: Memory | null) {
  return memory
    ? dataSize(memory.heapUsed) + " из " + dataSize(memory.heapTotal)
    : "—";
}
type Resources = {
  at: string;
  api: Memory;
  ram: {
    total: number;
    free: number;
    container: { usage: number; limit: number | null } | null;
  } | null;
  disk: { total: number; used: number; free: number; reserved: number } | null;
  postgres: {
    total: number;
    sharedBuffers: number;
    connections: number;
    groups: {
      name: string;
      bytes: number;
      tables: { name: string; bytes: number }[];
    }[];
  } | null;
  redis: {
    keys: number;
    used: number | null;
    resident: number | null;
    limit: number | null;
    aof: number | null;
    worker: Memory | null;
  } | null;
  backups: { at: string; bytes: number; count: number } | null;
};
const groupNames: Record<string, string> = {
  rss: "RSS",
  reports: "Отчёты и GOTO",
  queue: "Задания и расписания",
  daily: "Ежедневные отчёты",
  media: "Региональность СМИ",
  logs: "Журналы и учёт расходов",
  other: "Остальные данные PostgreSQL",
};

export function dataSize(value?: number | null) {
  if (value == null) return "—";
  const units = ["Б", "КиБ", "МиБ", "ГиБ", "ТиБ"];
  const index = Math.min(
    units.length - 1,
    Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)),
  );
  return (
    (value / 1024 ** index).toLocaleString("ru-RU", {
      maximumFractionDigits: 2,
    }) +
    " " +
    units[index]
  );
}

function ResourceContents() {
  const snapshot = useSnapshot<Resources>("admin/system/resources", 60_000);
  const data = snapshot?.data;
  if (!data)
    return snapshot?.error ? (
      <ErrorNotice>{snapshot.error}</ErrorNotice>
    ) : (
      <p role="status">Измеряем ресурсы…</p>
    );
  const { ram, disk, api: apiMemory, postgres, redis, backups } = data;
  const measuredBytes =
    postgres && redis?.aof != null && backups
      ? postgres.total + redis.aof + backups.bytes
      : null;
  return (
    <div className="stack">
      <ErrorNotice>{snapshot.error}</ErrorNotice>
      <p className="muted">
        Замер {systemDate(data.at)}. Обновляется раз в минуту, пока открыт
        раздел.
      </p>
      <section>
        <h3>Оперативная память</h3>
        <Metrics
          items={[
            [
              "ОЗУ системы, видимая API",
              ram &&
                dataSize(ram.total) +
                  " всего · " +
                  dataSize(Math.max(0, ram.total - ram.free)) +
                  " занято · " +
                  dataSize(ram.free) +
                  " доступно",
            ],
            ["API · физическая память процесса", dataSize(apiMemory.rss)],
            ["API · занято в куче JavaScript", heapSize(apiMemory)],
            [
              "Worker · физическая память процесса",
              dataSize(redis?.worker?.rss),
            ],
            ["Worker · занято в куче JavaScript", heapSize(redis?.worker)],
            ["Redis · память процесса", dataSize(redis?.resident)],
            [
              "Redis · память данных и служебных структур",
              dataSize(redis?.used),
            ],
            [
              "Лимит Redis",
              redis &&
                (redis.limit ? dataSize(redis.limit) : "Без заданного лимита"),
            ],
            [
              "PostgreSQL · настроенные общие буферы",
              dataSize(postgres?.sharedBuffers),
            ],
            ...(ram?.container
              ? [
                  [
                    "Контейнер API · использование и лимит",
                    dataSize(ram.container.usage) +
                      (ram.container.limit
                        ? " из " + dataSize(ram.container.limit)
                        : " · без заданного лимита"),
                  ] as [string, string],
                ]
              : []),
          ]}
        />
      </section>
      <section className="stack compact">
        <h3>Место на диске</h3>
        <div className="stack compact">
          <h4>Файловая система, которую видит API</h4>
          <Metrics
            items={[
              ["Общий объём", dataSize(disk?.total)],
              ["Занято на разделе", dataSize(disk?.used)],
              ["Доступно для записи", dataSize(disk?.free)],
              ["Свободно в резерве файловой системы", dataSize(disk?.reserved)],
            ]}
          />
          <p className="muted">
            Замер охватывает весь раздел API. Если на этом же разделе находятся
            ОС, Docker или другие программы, их файлы тоже входят в занятое
            место.
          </p>
        </div>
        <div className="stack compact">
          <h4>Измеренные данные сайта</h4>
          <Metrics
            items={[
              ["База PostgreSQL", dataSize(postgres?.total)],
              ["Подключений к базе", postgres?.connections],
              ["Активный журнал Redis (AOF)", dataSize(redis?.aof)],
              ["Ключей в Redis", redis?.keys],
              [
                "Резервные копии базы",
                backups &&
                  dataSize(backups.bytes) + " · файлов " + backups.count,
              ],
              [
                "Последний подсчёт резервных копий",
                backups && systemDate(backups.at),
              ],
              ...(measuredBytes !== null
                ? [
                    ["База, AOF и копии вместе", dataSize(measuredBytes)] as [
                      string,
                      string,
                    ],
                  ]
                : []),
            ]}
          />
          <p className="muted">
            База, журнал и копии могут храниться на разных разделах.
          </p>
        </div>
        {postgres && (
          <div className="stack compact">
            <h4>Размер таблиц и индексов PostgreSQL</h4>
            {postgres.groups.map((group) => (
              <details className="system-detail" key={group.name}>
                <summary>
                  {groupNames[group.name]} · {dataSize(group.bytes)}
                </summary>
                <dl className="system-rows">
                  {group.tables.map((table) => (
                    <div key={table.name}>
                      <dt>{table.name}</dt>
                      <dd>{dataSize(table.bytes)}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function SystemResources() {
  return (
    <Panel id="resources" title="Оперативная память и диск">
      <ResourceContents />
    </Panel>
  );
}

export const rssPhase: Record<string, string> = {
  discovering: "Поиск ленты",
  fetching: "Загрузка и разбор",
  saving: "Сохранение",
  queued: "Ожидает проверки",
  scheduled: "По расписанию",
  paused: "Выключено",
  retry: "Ожидает повтора",
  no_feed: "Лента не найдена",
};

export const rssErrors: Record<string, string> = {
  FEED_NOT_FOUND: "Лента не найдена",
  INVALID_FEED: "Адрес не вернул RSS, Atom или JSON Feed",
  RSS_NETWORK: "Не удалось подключиться",
  RSS_TIMEOUT: "Истекло время ожидания",
  RSS_REFRESH_FAILED: "Ленту не удалось обновить",
  RSS_PROXY_CONNECT: "Не удалось подключиться через прокси",
  RSS_PROXY_AUTH: "Ошибка авторизации прокси",
  RSS_PROXY_UNAVAILABLE: "Порты прокси временно недоступны",
};

type RssActivity = {
  enabled: boolean;
  enabledCountries: number;
  articles: number;
  latestSuccess: string | null;
  gdelt: {
    enabled: boolean;
    articles: number;
    deferred: number;
    progress: {
      files: number;
      missingFiles: number;
      lastMatches: number;
      lastDomains: number;
      nextMinute: string;
      currentMinute: string | null;
      processedAt: string | null;
      lastFileMinute: string | null;
      lastFailedMinute: string | null;
      lastError: string | null;
      backlogMinutes: number;
      processing: boolean;
    } | null;
  };
  stages: Record<string, number>;
  recent: {
    domain: string;
    phase: string | null;
    paused: boolean;
    lastError: string | null;
    scanStartedAt: string | null;
    checkedAt: string | null;
    nextAt: string;
  }[];
};

const gdeltErrors: Record<string, string> = {
  FILE_TIMEOUT: "Истекло время обработки файла",
  DOWNLOAD_INTERRUPTED: "Чтение файла прервано",
  WORKER_INTERRUPTED: "Попытка прервана обработчиком",
  FILE_TOO_LARGE: "Превышен размер файла",
  INVALID_NGRAM: "Файл не прошёл проверку формата",
  READ_FAILED: "Ошибка чтения или разбора файла",
};

export function RssActivityContents() {
  const snapshot = useSnapshot<RssActivity>("admin/rss/status", 10_000);
  const data = snapshot?.data;
  if (!data)
    return snapshot?.error ? (
      <ErrorNotice>{snapshot.error}</ErrorNotice>
    ) : (
      <p role="status">Загружаем состояние RSS…</p>
    );
  const { progress, deferred } = data.gdelt;
  return (
    <div className="stack compact">
      <ErrorNotice>{snapshot.error}</ErrorNotice>
      <Metrics
        items={[
          ["Сканирование", data.enabled ? "Включено" : "Выключено"],
          ["Стран со сканированием", data.enabled ? data.enabledCountries : 0],
          ["Статей в RSS-кэше", data.articles],
          ["Последнее успешное обновление", systemDate(data.latestSuccess)],
          ...Object.entries(rssPhase).map(
            ([phase, label]): [string, number] => [
              label,
              data.stages[phase] ?? 0,
            ],
          ),
        ]}
      />
      <details className="system-detail">
        <summary>
          GDELT Web NGrams · {data.gdelt.enabled ? "Включено" : "Выключено"}
        </summary>
        <Metrics
          items={[
            ["Статей в кэше GDELT", data.gdelt.articles],
            ["Обработано файлов", data.gdelt.progress?.files ?? 0],
            ["Минут без файла", data.gdelt.progress?.missingFiles ?? 0],
            [
              "Следующая минута в основной очереди",
              systemDate(progress?.nextMinute),
            ],
            [
              "Отставание основной очереди",
              progress && `${progress.backlogMinutes} мин.`,
            ],
            ["Отложено для повторной попытки", deferred],
            [
              "Сейчас разбирается файл за",
              systemDate(progress?.processing ? progress.currentMinute : null),
            ],
            [
              "Минута последнего разобранного файла",
              systemDate(progress?.lastFileMinute),
            ],
            [
              "Когда завершился последний разбор",
              systemDate(progress?.processedAt),
            ],
            ...(progress?.lastError
              ? [
                  [
                    "Последняя ошибка",
                    gdeltErrors[progress.lastError] ?? progress.lastError,
                  ] as [string, string],
                  [
                    "Минута файла с ошибкой",
                    systemDate(progress.lastFailedMinute),
                  ] as [string, string],
                ]
              : []),
            [
              "Совпадений в последнем файле",
              data.gdelt.progress?.lastMatches ?? 0,
            ],
            [
              "Добавлено доменов из последнего файла",
              data.gdelt.progress?.lastDomains ?? 0,
            ],
            [
              "Состояние",
              progress?.processing ? "Обработка файла" : "Ожидание",
            ],
          ]}
        />
      </details>
      {data.recent.length > 0 && (
        <details className="system-detail">
          <summary>Текущие проверки и последние проблемы</summary>
          {data.recent.map((feed) => (
            <details className="system-detail" key={feed.domain}>
              <summary>
                {feed.domain} ·{" "}
                {feed.phase
                  ? rssPhase[feed.phase]
                  : feed.paused
                    ? "Выключено"
                    : "Запланировано"}
              </summary>
              <Metrics
                items={[
                  ["Начало проверки", systemDate(feed.scanStartedAt)],
                  [
                    "Последняя завершённая проверка",
                    systemDate(feed.checkedAt),
                  ],
                  [
                    "Следующая попытка",
                    feed.paused || feed.phase ? "—" : systemDate(feed.nextAt),
                  ],
                  [
                    "Ошибка последней проверки",
                    feed.lastError &&
                      (rssErrors[feed.lastError] ?? feed.lastError),
                  ],
                ]}
              />
            </details>
          ))}
        </details>
      )}
    </div>
  );
}

type Activity = {
  at: string;
  schedules: {
    counts: Record<string, number>;
    next: {
      id: string;
      name: string;
      nextRunAt: string;
      lastRunAt: string | null;
      lastStartedAt: string | null;
      lastSuccessAt: string | null;
      lastError: string | null;
    }[];
  };
  goto: {
    mode: string;
    waiting: number;
    inProgress: number;
    resolved: number;
    backingOff: number;
  };
  media: {
    enabled: boolean;
    automatic: boolean;
    known: number;
    pending: number;
    inProgress: number;
    errors: number;
    providers: {
      id: string;
      name: string;
      enabled: boolean;
      inProgress: boolean;
      nextAt: string;
      lastError: string | null;
    }[];
  };
  mail: {
    enabled: boolean;
    intervalSeconds: number;
    lastCheckedAt: string | null;
    lastError: boolean;
  } | null;
  cleanup: string | null;
};

const gotoModes: Record<string, string> = {
  WATCHED: "В открытых отчётах",
  CONTINUOUS: "В фоне и в открытых отчётах",
  PAUSED: "На паузе",
};

function ProcessContents({ canManageGoto }: { canManageGoto: boolean }) {
  const snapshot = useSnapshot<Activity>("admin/system/activity", 15_000);
  const data = snapshot?.data;
  if (!data)
    return snapshot?.error ? (
      <ErrorNotice>{snapshot.error}</ErrorNotice>
    ) : (
      <p role="status">Загружаем состояние процессов…</p>
    );
  const { schedules, goto, media, mail } = data;
  return (
    <div className="stack compact">
      <ErrorNotice>{snapshot.error}</ErrorNotice>
      <p className="muted">Состояние на {systemDate(data.at)}</p>
      <details className="system-detail">
        <summary>
          Расписания ·{" "}
          {schedules.next.length
            ? "Ближайший запуск " + systemDate(schedules.next[0].nextRunAt)
            : "Нет запланированных запусков"}
        </summary>
        <Metrics
          items={[
            ["Своё расписание", schedules.counts.CUSTOM ?? 0],
            ["Наследуют общее", schedules.counts.INHERIT ?? 0],
            ["Выключены", schedules.counts.DISABLED ?? 0],
          ]}
        />
        {schedules.next.map((row) => (
          <details key={row.id} className="system-detail">
            <summary>
              {row.name} · {systemDate(row.nextRunAt)}
            </summary>
            <Metrics
              items={[
                ["Следующая попытка", systemDate(row.nextRunAt)],
                ["Последняя постановка в очередь", systemDate(row.lastRunAt)],
                ["Последнее начало работы", systemDate(row.lastStartedAt)],
                [
                  "Последнее успешное завершение",
                  systemDate(row.lastSuccessAt),
                ],
                ["Ошибка", row.lastError],
              ]}
            />
          </details>
        ))}
      </details>
      <details className="system-detail">
        <summary>Переходы GOTO · {gotoModes[goto.mode]}</summary>
        <Metrics
          items={[
            ["Доступны к обработке по времени", goto.waiting],
            ["Назначены расширениям", goto.inProgress],
            ["Ожидают повторной попытки", goto.backingOff],
            ["Разрешены и сохранены в кэше", goto.resolved],
          ]}
        />
        <p className="muted">
          Возможность взять ссылку зависит от режима и связи с расширением.
        </p>
        {canManageGoto && (
          <a href="#goto-settings-title">Настроить потоки GOTO</a>
        )}
      </details>
      <details className="system-detail">
        <summary>
          Региональность СМИ · {media.enabled ? "Включена" : "Выключена"}
        </summary>
        <Metrics
          items={[
            [
              "Автоматическое определение",
              media.automatic ? "Включено" : "Выключено",
            ],
            ["Доменов с известной страной", media.known],
            ["Запланировано доменов", media.pending],
            ["Обрабатываются", media.inProgress],
            ["Доменов с последней ошибкой", media.errors],
          ]}
        />
        {media.providers.map((provider) => (
          <details key={provider.id} className="system-detail">
            <summary>
              {provider.name} ·{" "}
              {provider.inProgress
                ? "Обработка"
                : provider.enabled
                  ? "Включён"
                  : "Выключен"}
            </summary>
            <Metrics
              items={[
                ["Доступность по расписанию", systemDate(provider.nextAt)],
                ["Последняя ошибка", provider.lastError],
              ]}
            />
          </details>
        ))}
      </details>
      <details className="system-detail">
        <summary>
          Импорт ежедневных DOCX из почты ·{" "}
          {mail?.enabled ? "Включён" : "Выключен"}
        </summary>
        <Metrics
          items={[
            ["Последняя проверка", mail && systemDate(mail.lastCheckedAt)],
            [
              "Результат",
              mail?.lastCheckedAt
                ? mail.lastError
                  ? "Ошибка"
                  : "Проверка завершена"
                : null,
            ],
            ["Интервал проверки", mail ? mail.intervalSeconds + " сек." : null],
          ]}
        />
      </details>
      <details className="system-detail">
        <summary>Очистка по сроку хранения</summary>
        <Metrics
          items={[["Последний успешный проход", systemDate(data.cleanup)]]}
        />
        <p className="muted">
          Сеансы, журналы, отчёты, GOTO и история ежедневных ссылок.
        </p>
      </details>
    </div>
  );
}

export function SystemProcesses({
  canManageGoto,
  rssTraffic,
}: {
  canManageGoto: boolean;
  rssTraffic?: ReactNode;
}) {
  return (
    <>
      <Panel id="background" title="Расписания и фоновые процессы">
        <ProcessContents canManageGoto={canManageGoto} />
      </Panel>
      <Panel id="rss" title="Сканирование RSS-лент">
        <RssActivityContents />
        {rssTraffic}
      </Panel>
    </>
  );
}

const taskPhases: Record<string, string> = {
  QUEUED: "В очереди",
  WAITING: "Ожидает",
  RUNNING: "Выполняется",
  CANCELLING: "Отменяется",
  RETRY_SCHEDULED: "Ожидает повтора",
  COMPLETED: "Завершено",
  COMPLETED_WITH_WARNINGS: "Есть предупреждения",
  CANCELLED: "Отменено",
  FAILED: "Ошибка",
  READY: "Готово к отправке",
  SENDING: "Отправляется",
  PENDING: "Ожидает провайдера",
  DONE: "Готово",
  UNKNOWN: "Требуется сверка",
  SKIPPED: "Пропущено",
};
const taskTypes: Record<string, string> = {
  PROFILE_REPORT: "Общий отчёт",
  CUSTOM_QUERY: "Разовый запрос",
  SCHEDULED_REPORT: "Отчёт по расписанию",
  SUPPLEMENTAL_REPORT: "Дополняющий запуск",
  USER_REPORT: "Личный отчёт",
  INTERNAL_REPORT: "Внутренний отчёт",
};

type Job = {
  id: string;
  profile: string;
  type: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  readyAt: string;
  attemptNo: number;
  errorCode: string | null;
  dispatch: { deliveredAt: string | null } | null;
  operations: Record<string, number>;
};
type ActivityDetail = {
  operations: Page<{
    position: number;
    status: string;
    submissions: number;
    nextActionAt: string;
    errorCode: string | null;
  }>;
  events: { id: string; status: string; action: string; createdAt: string }[];
  attempts: {
    number: number;
    status: string;
    startedAt: string;
    finishedAt: string | null;
    errorCode: string | null;
  }[];
};

function JobDetails({ job }: { job: Job }) {
  const [offset, setOffset] = useState(0);
  const snapshot = useSnapshot<ActivityDetail>(
    "admin/system/tasks/" + job.id + "?offset=" + offset,
    10_000,
  );
  const data = snapshot?.data;
  return (
    <div className="stack compact">
      <Metrics
        items={[
          ["Создано", systemDate(job.createdAt)],
          ["Передано в очередь", systemDate(job.dispatch?.deliveredAt)],
          ["Начало выполнения", systemDate(job.startedAt)],
          ["Следующий допуск к запуску", systemDate(job.readyAt)],
          ["Завершение", systemDate(job.finishedAt)],
          ["Попытка", job.attemptNo],
          ["Код ошибки", job.errorCode],
          ...Object.entries(job.operations).map(
            ([status, count]): [string, number] => [
              "Провайдер · " + (taskPhases[status] ?? status),
              count,
            ],
          ),
        ]}
      />
      <ErrorNotice>{snapshot?.error}</ErrorNotice>
      {!data && !snapshot?.error && <p role="status">Загружаем этапы…</p>}
      {data && (
        <>
          {data.operations.items.length > 0 && (
            <details className="system-detail">
              <summary>Операции провайдера</summary>
              <ul className="record-list">
                {data.operations.items.map((row) => (
                  <li key={row.position}>
                    <span>
                      № {row.position + 1} ·{" "}
                      {taskPhases[row.status] ?? row.status} · отправок{" "}
                      {row.submissions}
                    </span>
                    <small>
                      {row.errorCode ??
                        (["READY", "PENDING"].includes(row.status)
                          ? systemDate(row.nextActionAt)
                          : "")}
                    </small>
                  </li>
                ))}
              </ul>
              <Pagination
                offset={offset}
                nextOffset={data.operations.nextOffset}
                onChange={setOffset}
              />
            </details>
          )}
          <details className="system-detail">
            <summary>Последние события и попытки</summary>
            <ul className="record-list">
              {data.events.map((row) => (
                <li key={row.id}>
                  <span>
                    {taskPhases[row.status] ?? row.status} · {row.action}
                  </span>
                  <small>{systemDate(row.createdAt)}</small>
                </li>
              ))}
              {data.attempts.map((row) => (
                <li key={row.number}>
                  <span>
                    Попытка {row.number} ·{" "}
                    {taskPhases[row.status] ?? row.status}
                    {row.errorCode ? " · " + row.errorCode : ""}
                  </span>
                  <small>
                    {systemDate(row.startedAt)} → {systemDate(row.finishedAt)}
                  </small>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}

function JobRow({ job }: { job: Job }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <details
        className="system-detail"
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary>
          {job.profile} · {taskTypes[job.type] ?? job.type} ·{" "}
          {taskPhases[job.status] ?? job.status}
        </summary>
        {open && <JobDetails job={job} />}
      </details>
    </li>
  );
}

function JobsContents() {
  const [mode, setMode] = useState("active");
  const [offset, setOffset] = useState(0);
  const data = useSnapshot<Page<Job>>(
    "admin/system/tasks?mode=" + mode + "&offset=" + offset,
    10_000,
  );
  return (
    <div className="stack compact">
      <label>
        Показать задания
        <select
          value={mode}
          onChange={(event) => {
            setMode(event.target.value);
            setOffset(0);
          }}
        >
          <option value="active">Активные</option>
          <option value="recent">Недавно завершённые</option>
          <option value="errors">Ошибки и предупреждения</option>
        </select>
      </label>
      <ErrorNotice>{data?.error}</ErrorNotice>
      {!data && <p role="status">Загружаем задания…</p>}
      {data?.data && (
        <>
          {!data.data.items.length && <p>Заданий на этой странице нет.</p>}
          <ul className="record-list system-jobs">
            {data.data.items.map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
          </ul>
          <Pagination
            offset={offset}
            nextOffset={data.data.nextOffset}
            onChange={setOffset}
          />
        </>
      )}
    </div>
  );
}

export function SystemJobs() {
  return (
    <Panel id="jobs" title="Задания и этапы сбора">
      <JobsContents />
    </Panel>
  );
}
