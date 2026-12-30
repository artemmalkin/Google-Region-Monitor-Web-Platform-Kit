import { useEffect, useState, type FormEvent } from "react";
import type { SearchDateRange } from "../../../packages/core/src/search-url";
import { api, messageFor, write, type ProfileDetail } from "./api";
import { apiLabels, modeLabels } from "./monitoring-ui";
import { dailyCron, readRhythm, week, type Rhythm } from "./schedule-ui-rules";
import { SearchPeriod, readPeriod } from "./search-period";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const commonZones = new Map([
  [browserZone, "Ваш часовой пояс"],
  ["Europe/Moscow", "Москва"],
  ["Europe/Samara", "Самара"],
  ["UTC", "UTC"],
]);
const otherZones = (Intl.supportedValuesOf?.("timeZone") ?? []).filter(
  (zone) => !commonZones.has(zone),
);

type Options = {
  mode?: string;
  period?: string;
  dateRange?: SearchDateRange;
  maxPages?: number;
  searchType?: string;
  withAi?: boolean;
  groupIds?: string[];
  queryIndexes?: number[];
  profileRevision?: number;
};
type Schedule = {
  id: string;
  profileId: string | null;
  supplemental: boolean;
  policy: "CUSTOM" | "DISABLED" | "INHERIT";
  kind: "CRON" | "INTERVAL";
  cron: string | null;
  intervalMins: number | null;
  timezone: string;
  windowStart: string | null;
  windowEnd: string | null;
  activeFrom: string | null;
  activeUntil: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStartedAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  settings: Options;
};
type Choice = { id: string; name: string; profileType: string };
type ScheduleData = {
  schedules: Schedule[];
  profiles: Choice[];
  provider: { searchTypes: string[]; withAi: boolean };
};

const rhythms: Record<Rhythm, string> = {
  daily: "Каждый день",
  weekdays: "По будням",
  days: "По выбранным дням",
  interval: "Через равные интервалы",
  advanced: "Своё правило Cron",
};

const errorLabels: Record<string, string> = {
  INVALID_PROFILE: "Некорректная конфигурация профиля",
  UNKNOWN_QUERY_GROUP: "Группа запросов не найдена",
  NO_QUERIES: "У профиля нет запросов",
  QUEUE_LIMIT: "Лимит активных заданий",
  INVALID_SCHEDULE_SETTINGS: "Некорректные настройки расписания",
  PROFILE_INACTIVE: "Профиль в архиве",
  MISSED_WINDOW: "Пропущено окно запуска",
  NO_BASE_REPORT: "У профиля пока нет общего отчёта для дополнения",
  PROFILE_QUERIES_CHANGED:
    "Профиль обновился. Заново выберите запросы дополнения",
};

function showTime(value: string, timeZone: string) {
  return new Intl.DateTimeFormat("ru", {
    timeZone,
    dateStyle: "long",
    timeStyle: "short",
  }).format(new Date(value));
}

function Status({ schedule }: { schedule?: Schedule }) {
  if (!schedule) return null;
  return (
    <details className="schedule-details">
      <summary>История запусков</summary>
      <dl className="schedule-times">
        <div>
          <dt>Последнее срабатывание</dt>
          <dd>{schedule.lastRunAt ? dateLabel(schedule.lastRunAt) : "—"}</dd>
        </div>
        <div>
          <dt>Последний старт задачи</dt>
          <dd>
            {schedule.lastStartedAt ? dateLabel(schedule.lastStartedAt) : "—"}
          </dd>
        </div>
        <div>
          <dt>Последний успешный сбор</dt>
          <dd>
            {schedule.lastSuccessAt ? dateLabel(schedule.lastSuccessAt) : "—"}
          </dd>
        </div>
        {schedule.lastError && (
          <div>
            <dt>Последняя ошибка</dt>
            <dd>{errorLabels[schedule.lastError] ?? schedule.lastError}</dd>
          </div>
        )}
      </dl>
    </details>
  );
}

function QueryGroups({
  profileId,
  selected,
  onChange,
}: {
  profileId: string;
  selected: string[];
  onChange(ids: string[]): void;
}) {
  const [groups, setGroups] = useState<{ id: string; name: string }[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<ProfileDetail>("profiles/" + encodeURIComponent(profileId), {
      signal: controller.signal,
    })
      .then(({ config }) => {
        if (!controller.signal.aborted)
          setGroups(
            (config.queryGroups ?? []).map(({ id, name }, index) => ({
              id: id || "group-" + (index + 1),
              name,
            })),
          );
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [profileId]);

  return (
    <fieldset className="stack compact">
      <legend>Группы запросов</legend>
      <ErrorNotice>{error}</ErrorNotice>
      {!groups && !error && <p role="status">Загружаем группы…</p>}
      {groups && (
        <div className="check-list">
          <label>
            <input
              type="checkbox"
              checked={!selected.length}
              disabled={!selected.length}
              onChange={() => onChange([])}
            />
            Все группы
          </label>
          {groups.map(({ id, name }) => (
            <label key={id}>
              <input
                type="checkbox"
                checked={selected.includes(id)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...selected, id]
                      : selected.filter((item) => item !== id),
                  )
                }
              />
              {name}
            </label>
          ))}
          {selected
            .filter((id) => !groups.some((group) => group.id === id))
            .map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked
                  onChange={() =>
                    onChange(selected.filter((item) => item !== id))
                  }
                />
                Недоступная группа ({id})
              </label>
            ))}
        </div>
      )}
    </fieldset>
  );
}

function ScheduleForm({
  profile,
  schedule,
  global,
  provider,
  onSaved,
  supplemental = false,
}: {
  profile?: Choice;
  schedule?: Schedule;
  global?: Schedule;
  provider: ScheduleData["provider"];
  onSaved(result: Schedule): void;
  supplemental?: boolean;
}) {
  const allowsInherit = !supplemental && profile?.profileType === "STANDARD";
  const [policy, setPolicy] = useState(
    schedule?.policy ??
      (supplemental
        ? "CUSTOM"
        : allowsInherit
          ? "INHERIT"
          : profile
            ? "DISABLED"
            : "CUSTOM"),
  );
  const [initial] = useState(() => readRhythm(schedule));
  const [rhythm, setRhythm] = useState(initial.rhythm);
  const [time, setTime] = useState(initial.time);
  const [days, setDays] = useState(initial.days);
  const [zone, setZone] = useState(schedule?.timezone ?? browserZone);
  const [mode, setMode] = useState(schedule?.settings.mode ?? "google_api");
  const [searchType, setSearchType] = useState(
    schedule?.settings.searchType ?? provider.searchTypes[0] ?? "web",
  );
  const [selectedGroups, setSelectedGroups] = useState(
    schedule?.settings.groupIds ?? [],
  );
  const [selectedQueries, setSelectedQueries] = useState(
    schedule?.settings.queryIndexes,
  );
  const [queryProfile, setQueryProfile] = useState<ProfileDetail>();
  const [queryError, setQueryError] = useState("");
  const profileId = profile?.id;
  useEffect(() => {
    if (!supplemental || !profileId) return;
    const controller = new AbortController();
    void api<ProfileDetail>("profiles/" + encodeURIComponent(profileId), {
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        setQueryProfile(result);
        if (
          schedule?.settings.queryIndexes &&
          schedule.settings.profileRevision !== result.revision
        )
          setSelectedQueries([]);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setQueryError(messageFor(failure));
      });
    return () => controller.abort();
  }, [
    supplemental,
    profileId,
    schedule?.settings.profileRevision,
    schedule?.settings.queryIndexes,
  ]);
  let nextQuery = 0;
  const groupQueries = queryProfile?.config.queryGroups;
  const queryGroups = (
    groupQueries?.length
      ? groupQueries
      : [{ name: "Запросы", queries: queryProfile?.config.queries ?? [] }]
  ).map(({ name, queries }) => ({
    name,
    items: queries.map((text) => ({ index: nextQuery++, text })),
  }));
  const availableQueryIndexes = queryGroups.flatMap(({ items }) =>
    items.filter(({ text }) => text.trim()).map(({ index }) => index),
  );
  const [notice, setNotice] = useState("");
  const [validation, setValidation] = useState("");
  const action = useAction();
  const custom = policy === "CUSTOM";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? "").trim();
    const windowStart = custom ? text("windowStart") : schedule?.windowStart;
    const windowEnd = custom ? text("windowEnd") : schedule?.windowEnd;
    const intervalMins =
      Number(text("interval")) * Number(text("intervalUnit"));
    const active = (key: string) => {
      const value = text(key);
      return value ? new Date(value + "Z").toISOString() : null;
    };
    setNotice("");
    setValidation("");
    if (
      custom &&
      supplemental &&
      (!queryProfile ||
        !availableQueryIndexes.length ||
        selectedQueries?.length === 0)
    ) {
      setValidation("Выберите хотя бы один запрос для дополнения.");
      return;
    }
    if (custom && rhythm === "days" && !days.length) {
      setValidation("Выберите хотя бы один день недели.");
      return;
    }
    if (
      custom &&
      rhythm === "interval" &&
      (intervalMins < 1 || intervalMins > 43200)
    ) {
      setValidation("Укажите интервал не больше 30 дней.");
      return;
    }
    if (
      custom &&
      (Boolean(windowStart) !== Boolean(windowEnd) ||
        (windowStart && windowStart === windowEnd))
    ) {
      setValidation(
        "Укажите два разных времени для окна запуска или оставьте оба поля пустыми.",
      );
      return;
    }
    const activeFrom = custom
      ? active("activeFrom")
      : (schedule?.activeFrom ?? null);
    const activeUntil = custom
      ? active("activeUntil")
      : (schedule?.activeUntil ?? null);
    if (activeFrom && activeUntil && activeFrom >= activeUntil) {
      setValidation("Окончание расписания должно быть позже начала.");
      return;
    }
    const timing = custom
      ? rhythm === "interval"
        ? { kind: "INTERVAL", intervalMins }
        : {
            kind: "CRON",
            cron:
              rhythm === "advanced"
                ? text("cron")
                : dailyCron(rhythm, time, days),
          }
      : schedule?.kind === "INTERVAL"
        ? { kind: "INTERVAL", intervalMins: schedule.intervalMins }
        : { kind: "CRON", cron: schedule?.cron ?? "0 9 * * *" };
    const searchPeriod = readPeriod(data);
    const options = custom
      ? {
          ...schedule?.settings,
          ...searchPeriod,
          dateRange: searchPeriod.dateRange,
          mode,
          maxPages: Number(text("maxPages")),
          searchType: mode === "2captcha_scrape" ? "web" : searchType,
          withAi: data.has("withAi"),
          groupIds: supplemental
            ? []
            : !profile && data.has("legacyGroups")
              ? text("legacyGroups")
                  .split(/[\n,]+/)
                  .map((part) => part.trim())
                  .filter(Boolean)
              : selectedGroups,
          ...(supplemental && {
            queryIndexes: selectedQueries,
            profileRevision: queryProfile?.revision,
          }),
        }
      : (schedule?.settings ?? {});
    void action.run(async () => {
      const path = profile
        ? "admin/schedules/profiles/" + encodeURIComponent(profile.id)
        : "admin/schedules/global";
      const supplementPath = supplemental
        ? "/supplements" +
          (schedule
            ? "/" + encodeURIComponent(schedule.id.slice("supplement:".length))
            : "")
        : "";
      const result = await write<Schedule>(
        path + supplementPath,
        supplemental && !schedule ? "POST" : "PUT",
        {
          ...timing,
          policy,
          timezone: zone,
          window:
            windowStart && windowEnd
              ? { start: windowStart, end: windowEnd }
              : null,
          activeFrom,
          activeUntil,
          options,
        },
      );
      onSaved(result);
      setNotice("Расписание сохранено.");
    });
  }

  const next =
    policy === "INHERIT" && global?.policy === "CUSTOM"
      ? global
      : custom
        ? schedule
        : undefined;
  return (
    <form className="panel stack schedule-form" onSubmit={submit}>
      <div className="schedule-heading">
        <h2>
          {supplemental
            ? `Дополнение общего отчёта · ${profile?.name}`
            : (profile?.name ?? "Общее расписание")}
        </h2>
        <p className="muted">
          {supplemental
            ? "Этот запуск добавляет новые статьи в последний общий отчёт профиля."
            : profile
              ? "Выберите, когда обновлять общий отчёт этого профиля."
              : "Действует для активных стандартных профилей, которые используют общее расписание."}
        </p>
      </div>
      <fieldset className="stack compact schedule-step">
        <legend>Как запускать отчёт</legend>
        <label>
          <span className="sr-only">Режим запуска</span>
          <select
            aria-label="Режим запуска"
            value={policy}
            onChange={(event) =>
              setPolicy(event.target.value as Schedule["policy"])
            }
          >
            {allowsInherit && (
              <option value="INHERIT">По общему расписанию</option>
            )}
            <option value="CUSTOM">
              {profile ? "По своему расписанию" : "Запускать автоматически"}
            </option>
            <option value="DISABLED">Не запускать автоматически</option>
          </select>
        </label>
        {policy === "INHERIT" && global?.policy !== "CUSTOM" && (
          <p className="muted">Общее расписание сейчас выключено.</p>
        )}
      </fieldset>
      {custom && (
        <>
          <fieldset className="stack compact schedule-step">
            <legend>Когда запускать</legend>
            <div className="field-grid">
              <label>
                Повтор
                <select
                  aria-label="Повтор"
                  value={rhythm}
                  onChange={(event) => setRhythm(event.target.value as Rhythm)}
                >
                  {Object.entries(rhythms).map(([id, title]) => (
                    <option value={id} key={id}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Часовой пояс
                <select
                  aria-label="Часовой пояс"
                  value={zone}
                  onChange={(event) => setZone(event.target.value)}
                >
                  <optgroup label="Быстрый выбор">
                    {Array.from(commonZones).map(([id, title]) => (
                      <option value={id} key={id}>
                        {title} · {id}
                      </option>
                    ))}
                    {!commonZones.has(zone) && !otherZones.includes(zone) && (
                      <option value={zone}>{zone}</option>
                    )}
                  </optgroup>
                  <optgroup label="Другие часовые пояса">
                    {otherZones.map((id) => (
                      <option key={id} value={id}>
                        {id.replaceAll("_", " ")}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
            </div>
            {rhythm === "interval" ? (
              <div className="field-grid">
                <label>
                  Интервал
                  <input
                    name="interval"
                    type="number"
                    min={1}
                    max={43200}
                    defaultValue={initial.interval}
                    required
                  />
                </label>
                <label>
                  Единица времени
                  <select name="intervalUnit" defaultValue={initial.unit}>
                    <option value={1}>Минуты</option>
                    <option value={60}>Часы</option>
                    <option value={1440}>Дни</option>
                  </select>
                </label>
              </div>
            ) : rhythm === "advanced" ? (
              <label>
                Выражение Cron (5 полей)
                <input
                  name="cron"
                  maxLength={150}
                  defaultValue={schedule?.cron ?? "0 9 * * *"}
                  required
                />
              </label>
            ) : (
              <>
                <label>
                  Время запуска
                  <input
                    type="time"
                    value={time}
                    onChange={(event) => setTime(event.target.value)}
                    required
                  />
                </label>
                {rhythm === "days" && (
                  <fieldset className="schedule-weekdays">
                    <legend>Дни недели</legend>
                    {week.map(([id, short, title]) => (
                      <label key={id} title={title}>
                        <input
                          type="checkbox"
                          aria-label={title}
                          checked={days.includes(id)}
                          onChange={(event) =>
                            setDays(
                              event.target.checked
                                ? [...days, id]
                                : days.filter((day) => day !== id),
                            )
                          }
                        />
                        {short}
                      </label>
                    ))}
                  </fieldset>
                )}
              </>
            )}
          </fieldset>
          <fieldset className="stack compact schedule-step">
            <legend>Что искать</legend>
            <SearchPeriod
              value={schedule?.settings.period}
              dates={schedule?.settings.dateRange}
              scheduled
              timeZone={zone}
            />
            <div className="field-grid">
              <label>
                Источник · 2Captcha
                <select
                  aria-label="Источник"
                  value={mode}
                  onChange={(event) => setMode(event.target.value)}
                >
                  {Object.entries(modeLabels).map(([id, title]) => (
                    <option key={id} value={id}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
              {mode !== "2captcha_scrape" && (
                <label>
                  Тип поиска
                  <select
                    aria-label="Тип поиска"
                    value={searchType}
                    onChange={(event) => setSearchType(event.target.value)}
                  >
                    {!provider.searchTypes.includes(searchType) && (
                      <option value={searchType}>
                        {apiLabels[searchType] ?? searchType} · недоступен
                      </option>
                    )}
                    {provider.searchTypes.map((id) => (
                      <option value={id} key={id}>
                        {apiLabels[id]}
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
                  defaultValue={schedule?.settings.maxPages ?? 1}
                  required
                />
              </label>
            </div>
            {supplemental && (
              <fieldset className="stack compact">
                <legend>Запросы для дополнения</legend>
                <ErrorNotice>{queryError}</ErrorNotice>
                {!queryProfile && !queryError && (
                  <p role="status">Загружаем запросы…</p>
                )}
                {queryProfile && (
                  <>
                    <div className="actions">
                      <button
                        type="button"
                        className="outline"
                        onClick={() => setSelectedQueries(undefined)}
                      >
                        Выбрать все
                      </button>
                      <button
                        type="button"
                        className="outline"
                        onClick={() => setSelectedQueries([])}
                      >
                        Снять все
                      </button>
                    </div>
                    {queryGroups.map(({ name, items }, index) => (
                      <fieldset className="check-list" key={index}>
                        <legend>{name}</legend>
                        {items
                          .filter(({ text }) => text.trim())
                          .map(({ index, text }) => (
                            <label key={index}>
                              <input
                                type="checkbox"
                                checked={
                                  selectedQueries?.includes(index) ?? true
                                }
                                onChange={(event) => {
                                  const active =
                                    selectedQueries ?? availableQueryIndexes;
                                  setSelectedQueries(
                                    event.target.checked
                                      ? [...active, index]
                                      : active.filter((item) => item !== index),
                                  );
                                }}
                              />
                              {text}
                            </label>
                          ))}
                      </fieldset>
                    ))}
                  </>
                )}
              </fieldset>
            )}
          </fieldset>
          <details className="schedule-details">
            <summary>Дополнительные настройки</summary>
            <div className="stack">
              {provider.withAi &&
                mode !== "2captcha_scrape" &&
                ["web", "web_news"].includes(searchType) && (
                  <div className="check-list">
                    <label>
                      <input
                        type="checkbox"
                        name="withAi"
                        defaultChecked={schedule?.settings.withAi}
                      />
                      Включить AI Overview для Web
                    </label>
                  </div>
                )}
              {profile && !supplemental ? (
                <QueryGroups
                  profileId={profile.id}
                  selected={selectedGroups}
                  onChange={setSelectedGroups}
                />
              ) : (
                !supplemental &&
                (schedule?.settings.groupIds?.length ?? 0) > 0 && (
                  <label>
                    Ограничение по группам запросов (ID)
                    <textarea
                      name="legacyGroups"
                      defaultValue={selectedGroups.join("\n")}
                    />
                  </label>
                )
              )}
              <fieldset className="field-grid">
                <legend>
                  Разрешённое время запуска (в выбранном часовом поясе)
                </legend>
                <label>
                  С
                  <input
                    name="windowStart"
                    type="time"
                    defaultValue={schedule?.windowStart ?? ""}
                  />
                </label>
                <label>
                  До
                  <input
                    name="windowEnd"
                    type="time"
                    defaultValue={schedule?.windowEnd ?? ""}
                  />
                </label>
              </fieldset>
              <fieldset className="field-grid">
                <legend>Срок действия, UTC</legend>
                <label>
                  Начало
                  <input
                    name="activeFrom"
                    type="datetime-local"
                    defaultValue={schedule?.activeFrom?.slice(0, 16) ?? ""}
                  />
                </label>
                <label>
                  Окончание
                  <input
                    name="activeUntil"
                    type="datetime-local"
                    defaultValue={schedule?.activeUntil?.slice(0, 16) ?? ""}
                  />
                </label>
              </fieldset>
            </div>
          </details>
        </>
      )}
      <ErrorNotice>{validation || action.error}</ErrorNotice>
      <div className="actions schedule-save">
        <button disabled={action.busy}>Сохранить расписание</button>
        {next?.nextRunAt && (
          <p className="muted">
            Следующий сохранённый запуск:{" "}
            {showTime(next.nextRunAt, next.timezone)} · {next.timezone}
          </p>
        )}
      </div>
      {notice && (
        <p role="status" className="success">
          {notice}
        </p>
      )}
      <Status schedule={schedule} />
    </form>
  );
}

export function Schedules() {
  const [data, setData] = useState<ScheduleData>();
  const [selected, setSelected] = useState("");
  const [selectedSupplement, setSelectedSupplement] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void api<ScheduleData>("admin/schedules", { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setData(result);
          setError("");
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [attempt]);

  const profile = data?.profiles.find((item) => item.id === selected);
  const supplemental = Boolean(profile && selectedSupplement);
  const supplements =
    data?.schedules.filter(
      (item) => item.supplemental && item.profileId === profile?.id,
    ) ?? [];
  const schedule = supplemental
    ? supplements.find((item) => item.id === selectedSupplement)
    : data?.schedules.find(
        (item) =>
          !item.supplemental && item.profileId === (profile?.id ?? null),
      );
  return (
    <main className="catalog schedule-page">
      <div className="page-heading">
        <h1>Расписания</h1>
        <button
          className="outline"
          type="button"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Обновить
        </button>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {!data && !error && <p role="status">Загружаем расписания…</p>}
      {data && (
        <div className="stack">
          <label className="panel schedule-target">
            Какое расписание настроить
            <select
              aria-label="Какое расписание настроить"
              value={selected}
              onChange={(event) => {
                setSelected(event.target.value);
                setSelectedSupplement("");
              }}
            >
              <option value="">Общее расписание</option>
              {data.profiles.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {profile && (
            <label className="panel schedule-target">
              Запуск профиля
              <select
                value={selectedSupplement}
                onChange={(event) => setSelectedSupplement(event.target.value)}
              >
                <option value="">Основной общий отчёт</option>
                {supplements.map((item, index) => (
                  <option key={item.id} value={item.id}>
                    {`Дополнение ${index + 1}${item.nextRunAt ? " · " + showTime(item.nextRunAt, item.timezone) : item.policy === "DISABLED" ? " · выключено" : ""}`}
                  </option>
                ))}
                <option value="new">Добавить дополняющий запуск</option>
              </select>
            </label>
          )}
          <ScheduleForm
            key={selected + "." + selectedSupplement + "." + attempt}
            profile={profile}
            schedule={schedule}
            global={data.schedules.find((item) => !item.profileId)}
            provider={data.provider}
            supplemental={supplemental}
            onSaved={(result) => {
              setData(
                (current) =>
                  current && {
                    ...current,
                    schedules: [
                      ...current.schedules.filter(
                        (item) => item.id !== result.id,
                      ),
                      result,
                    ],
                  },
              );
              if (result.supplemental) setSelectedSupplement(result.id);
            }}
          />
        </div>
      )}
    </main>
  );
}
