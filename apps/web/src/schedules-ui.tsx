import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { apiLabels, modeLabels, PeriodSelect } from "./monitoring-ui";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const zones = new Set([
  "UTC",
  "Europe/Moscow",
  "Europe/Samara",
  browserZone,
  ...(Intl.supportedValuesOf?.("timeZone") ?? []),
]);
function zoneOptions(current: string) {
  return [...new Set([current, ...zones])].sort().map((zone) => {
    try {
      const offset = new Intl.DateTimeFormat("en", {
        timeZone: zone,
        timeZoneName: "shortOffset",
      })
        .formatToParts(new Date())
        .find((part) => part.type === "timeZoneName")?.value;
      return {
        zone,
        label: zone.replaceAll("_", " ") + (offset ? " · " + offset : ""),
      };
    } catch {
      return { zone, label: zone };
    }
  });
}

type Schedule = {
  id: string;
  profileId: string | null;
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
  settings: {
    mode?: string;
    period?: string;
    maxPages?: number;
    searchType?: string;
    withAi?: boolean;
    groupIds?: string[];
  };
};
type Choice = { id: string; name: string; profileType: string };
type ProviderSettings = { searchTypes: string[]; withAi: boolean };
type ScheduleData = {
  schedules: Schedule[];
  profiles: Choice[];
  provider: ProviderSettings;
};

const errorLabels: Record<string, string> = {
  INVALID_PROFILE: "Некорректная конфигурация профиля",
  UNKNOWN_QUERY_GROUP: "Группа запросов не найдена",
  NO_QUERIES: "У профиля нет запросов",
  QUEUE_LIMIT: "Лимит активных заданий",
  INVALID_SCHEDULE_SETTINGS: "Некорректные настройки расписания",
  PROFILE_INACTIVE: "Профиль в архиве",
  MISSED_WINDOW: "Пропущено окно запуска",
};

function ScheduleForm({
  profile,
  schedule,
  provider,
  onSaved,
}: {
  profile?: Choice;
  schedule?: Schedule;
  provider: ProviderSettings;
  onSaved(result: Schedule): void;
}) {
  const allowsInherit = profile?.profileType === "STANDARD";
  const [policy, setPolicy] = useState(
    schedule?.policy ?? (allowsInherit ? "INHERIT" : "DISABLED"),
  );
  const [kind, setKind] = useState(schedule?.kind ?? "INTERVAL");
  const [mode, setMode] = useState(schedule?.settings.mode ?? "google_api");
  const [searchType, setSearchType] = useState(
    provider.searchTypes.includes(schedule?.settings.searchType ?? "")
      ? (schedule?.settings.searchType ?? "web")
      : provider.searchTypes[0],
  );
  const action = useAction();
  const [notice, setNotice] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? "").trim();
    void action.run(async () => {
      const active = (key: string) => {
        const value = text(key);
        return value ? new Date(value + "Z").toISOString() : null;
      };
      const windowStart =
        policy === "CUSTOM" ? text("windowStart") : schedule?.windowStart;
      const windowEnd =
        policy === "CUSTOM" ? text("windowEnd") : schedule?.windowEnd;
      const options = {
        mode,
        period: text("period") || schedule?.settings.period || "day",
        maxPages: Number(text("maxPages") || schedule?.settings.maxPages || 1),
        searchType: text("searchType") || "web",
        withAi: data.has("withAi"),
        groupIds: text("groups")
          .split(/[\n,]+/)
          .map((part) => part.trim())
          .filter(Boolean),
      };
      const result = await write<Schedule>(
        profile
          ? "admin/schedules/profiles/" + encodeURIComponent(profile.id)
          : "admin/schedules/global",
        "PUT",
        {
          policy,
          timezone: text("timezone") || schedule?.timezone || browserZone,
          kind,
          ...(kind === "CRON"
            ? { cron: text("cron") || schedule?.cron || "0 9 * * *" }
            : {
                intervalMins: Number(
                  text("interval") || schedule?.intervalMins || 60,
                ),
              }),
          window:
            windowStart || windowEnd
              ? { start: windowStart, end: windowEnd }
              : null,
          activeFrom:
            policy === "CUSTOM"
              ? active("activeFrom")
              : (schedule?.activeFrom ?? null),
          activeUntil:
            policy === "CUSTOM"
              ? active("activeUntil")
              : (schedule?.activeUntil ?? null),
          options:
            policy === "CUSTOM" ? options : (schedule?.settings ?? options),
        },
      );
      onSaved(result);
      setNotice("Расписание сохранено.");
    });
  }

  return (
    <form className="panel stack" onSubmit={submit}>
      <h2>{profile?.name ?? "Глобальное расписание"}</h2>
      <p>
        {profile
          ? "Настройки этого профиля."
          : "Правило для активных стандартных профилей без отдельного расписания."}
      </p>
      <ErrorNotice>{action.error}</ErrorNotice>
      <label>
        Режим
        <select
          value={policy}
          onChange={(event) =>
            setPolicy(event.target.value as Schedule["policy"])
          }
        >
          {allowsInherit && (
            <option value="INHERIT">Наследовать глобальное</option>
          )}
          <option value="DISABLED">Отключено</option>
          <option value="CUSTOM">
            {profile ? "Индивидуальное" : "Включено"}
          </option>
        </select>
      </label>
      {policy === "CUSTOM" && (
        <>
          <div className="field-grid">
            <label>
              Повтор
              <select
                value={kind}
                onChange={(event) =>
                  setKind(event.target.value as Schedule["kind"])
                }
              >
                <option value="INTERVAL">Интервал</option>
                <option value="CRON">Cron</option>
              </select>
            </label>
            {kind === "CRON" ? (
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
              <label>
                Интервал, минут
                <input
                  name="interval"
                  type="number"
                  min={1}
                  max={43200}
                  defaultValue={schedule?.intervalMins ?? 60}
                  required
                />
              </label>
            )}
            <label>
              Часовой пояс
              <select
                name="timezone"
                defaultValue={schedule?.timezone ?? browserZone}
                required
              >
                {zoneOptions(schedule?.timezone ?? browserZone).map(
                  ({ zone, label }) => (
                    <option key={zone} value={zone}>
                      {label}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label>
              Источник
              <select
                value={mode}
                onChange={(event) => setMode(event.target.value)}
              >
                {Object.entries(modeLabels).map(([key, title]) => (
                  <option key={key} value={key}>
                    {title}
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
                  {provider.searchTypes.map((key) => (
                    <option value={key} key={key}>
                      {apiLabels[key]}
                    </option>
                  ))}
                </select>
              </label>
            )}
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
                    AI Overview для Web
                  </label>
                </div>
              )}
            <label>
              Период результатов
              <PeriodSelect value={schedule?.settings.period} />
            </label>
            <label>
              Страниц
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
          <fieldset className="field-grid">
            <legend>Окно запуска по местному времени</legend>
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
          <label>
            ID групп запросов (необязательно)
            <textarea
              name="groups"
              defaultValue={schedule?.settings.groupIds?.join("\n") ?? ""}
            />
          </label>
        </>
      )}
      <button disabled={action.busy}>Сохранить расписание</button>
      <p role="status">{notice}</p>
      {schedule && (
        <dl className="schedule-times">
          <div>
            <dt>Следующий запуск</dt>
            <dd>{schedule.nextRunAt ? dateLabel(schedule.nextRunAt) : "—"}</dd>
          </div>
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
      )}
    </form>
  );
}

export function Schedules() {
  const [data, setData] = useState<ScheduleData>();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void api<ScheduleData>("admin/schedules", { signal: controller.signal })
      .then(setData)
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [attempt]);

  const profile = data?.profiles.find((item) => item.id === selected);
  const items = data?.schedules ?? [];
  const schedule = items.find(
    (item) => item.profileId === (profile?.id ?? null),
  );
  return (
    <main className="catalog">
      <div className="page-heading">
        <h1>Расписания</h1>
        <button
          className="outline"
          onClick={() => {
            setError("");
            setAttempt((v) => v + 1);
          }}
        >
          Обновить
        </button>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {data && (
        <div className="manage-grid">
          <section className="panel stack">
            <label>
              Расписание профиля
              <select
                value={selected}
                onChange={(event) => setSelected(event.target.value)}
              >
                <option value="">Глобальное</option>
                {data.profiles.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          </section>
          <ScheduleForm
            key={selected}
            profile={profile}
            schedule={schedule}
            provider={data.provider}
            onSaved={(result) => {
              setData({
                ...data,
                schedules: [
                  ...items.filter((item) => item.id !== result.id),
                  result,
                ],
              });
            }}
          />
        </div>
      )}
    </main>
  );
}
