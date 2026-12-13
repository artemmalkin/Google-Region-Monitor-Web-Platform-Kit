import { useEffect, useState } from "react";
import {
  collectionWorkload,
  operationKey,
  type BudgetRate,
  type OperationKind,
  type WorkloadOptions,
} from "../../../packages/core/src/collection/workload";
import { api, messageFor, type Profile } from "./api";
import { apiLabels, modeLabels } from "./monitoring-ui";
import { groupProfiles } from "./profile-groups";
import { ErrorNotice } from "./security-ui";

type History = {
  budgetRates?: BudgetRate[];
  types?: { type: string; average: number | null; completed: number }[];
};
type Scenario = Omit<WorkloadOptions, "maxPages"> & {
  pages: string;
  runs: string;
  queries: string;
};
type SharedScenario = Omit<Scenario, "mode" | "searchType" | "withAi"> & {
  mode: Scenario["mode"] | "";
  searchType: Scenario["searchType"] | "";
};
const sharedDefaults: SharedScenario = {
  mode: "",
  searchType: "",
  pages: "10",
  runs: "3",
  queries: "",
};

const modes = ["google_api", "2captcha_scrape", "combined"] as const;
const searchTypes = ["web", "news", "web_news", "ai_mode"] as const;
const sourceNames = {
  web: "Google Search API · Веб-поиск",
  news: "Google Search API · Новости",
  ai_mode: "Google AI Mode",
  scrape: "2Captcha Scrape",
};
const number = new Intl.NumberFormat("ru-RU");
const money = new Intl.NumberFormat("ru-RU", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 8,
});

function availableModes(profile: Profile) {
  return modes.filter(
    (mode) =>
      profile.monitoring.modes.includes(mode) &&
      (mode === "2captcha_scrape" || profile.monitoring.searchTypes.length > 0),
  );
}

function monthNow() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function validInteger(value: string, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maximum;
}

function profileDefaults(profile: Profile, shared: SharedScenario): Scenario {
  const allowed = availableModes(profile);
  const types = profile.monitoring.searchTypes;
  const count = profile.queryCount ?? 0;
  return {
    ...shared,
    mode:
      shared.mode && allowed.includes(shared.mode)
        ? shared.mode
        : allowed.includes("combined")
          ? "combined"
          : allowed[0],
    searchType:
      shared.searchType && types.includes(shared.searchType)
        ? shared.searchType
        : types.includes("web_news")
          ? "web_news"
          : (searchTypes.find((type) => types.includes(type)) ?? "web"),
    queries:
      shared.queries === "" || validInteger(shared.queries)
        ? String(
            shared.queries === ""
              ? count
              : Math.min(count, Number(shared.queries)),
          )
        : shared.queries,
    withAi: false,
  };
}

function priceFor(kind: OperationKind, history: History | null | undefined) {
  const exact = history?.budgetRates?.find(
    (rate) => operationKey(rate) === operationKey(kind),
  );
  if (exact)
    return {
      value: exact.average,
      text: `Средняя по совпадающим задачам (${exact.count})`,
    };
  const type = kind.source === "scrape" ? "scrape" : "google_search";
  const overall = history?.types?.find((entry) => entry.type === type);
  return {
    value: overall?.average ?? null,
    text:
      overall?.average != null
        ? type === "scrape"
          ? `Средняя по задачам Scrape (${overall.completed})`
          : `Средняя по задачам Google Search API без разбивки по глубине (${overall.completed})`
        : "Введите цену за одно задание",
  };
}

export function BudgetCalculator({
  history,
  canReadHistory,
}: {
  history?: History | null;
  canReadHistory: boolean;
}) {
  const [profiles, setProfiles] = useState<Profile[]>();
  const [error, setError] = useState("");
  const [month, setMonth] = useState(monthNow);
  const [shared, setShared] = useState(sharedDefaults);
  const [selected, setSelected] = useState(
    new Map<string, Partial<Scenario>>(),
  );
  const [overrides, setOverrides] = useState<Record<string, string>>({});

  useEffect(() => {
    const controller = new AbortController();
    void api<Profile[]>("profiles?queryCounts=1", { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted)
          setProfiles(
            items.filter(
              (profile) =>
                profile.isActive &&
                (profile.queryCount ?? 0) > 0 &&
                availableModes(profile).length,
            ),
          );
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);

  function choose(profile: Profile, checked: boolean) {
    setSelected((previous) => {
      const next = new Map(previous);
      if (checked) next.set(profile.id, {});
      else next.delete(profile.id);
      return next;
    });
  }

  function chooseAll() {
    setSelected(
      (previous) =>
        new Map(profiles?.map(({ id }) => [id, previous.get(id) ?? {}])),
    );
  }

  function editShared<K extends keyof SharedScenario>(
    key: K,
    value: SharedScenario[K],
  ) {
    setShared((previous) => ({ ...previous, [key]: value }));
    setSelected(
      (previous) =>
        new Map(
          [...previous].map(([id, fields]) => {
            const next = { ...fields };
            delete next[key];
            return [id, next];
          }),
        ),
    );
  }

  function edit(profile: Profile, patch: Partial<Scenario>) {
    setSelected((previous) => {
      const current = previous.get(profile.id);
      return current
        ? new Map(previous).set(profile.id, { ...current, ...patch })
        : previous;
    });
  }

  const [year, monthNumber] = month.split("-").map(Number);
  const days =
    year >= 100 && monthNumber >= 1 && monthNumber <= 12
      ? new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
      : 0;
  const rates = new Map<string, OperationKind>();
  const rows = (profiles ?? []).flatMap((profile) => {
    const overrides = selected.get(profile.id);
    if (!overrides) return [];
    const scenario = { ...profileDefaults(profile, shared), ...overrides };
    const aiOnly =
      scenario.mode === "google_api" && scenario.searchType === "ai_mode";
    const maxPages = aiOnly ? 1 : Number(scenario.pages);
    const valid =
      validInteger(String(maxPages), 10) &&
      validInteger(scenario.queries, profile.queryCount) &&
      validInteger(scenario.runs);
    const work = valid
      ? collectionWorkload({ ...scenario, maxPages }, Number(scenario.queries))
      : [];
    for (const kind of work) rates.set(operationKey(kind), kind);
    return [{ profile, scenario, aiOnly, valid, work }];
  });

  const prices = [...rates.entries()].map(([key, kind]) => {
    const automatic = priceFor(kind, history);
    const manual = overrides[key];
    const parsed =
      manual === undefined ? automatic.value : Number(manual.replace(",", "."));
    const value =
      parsed !== null &&
      Number.isFinite(parsed) &&
      parsed >= 0 &&
      (manual === undefined || /^\d{1,8}(?:[.,]\d{1,12})?$/.test(manual.trim()))
        ? parsed
        : null;
    return { key, kind, value, automatic };
  });
  const pricesByKey = new Map(prices.map(({ key, value }) => [key, value]));
  const predictions = rows.map((row) => {
    const jobsPerReport = row.work.reduce(
      (total, kind) => total + kind.count,
      0,
    );
    const jobsPerDay = jobsPerReport * Number(row.scenario.runs);
    const parts = row.work.map((kind) => {
      const price = pricesByKey.get(operationKey(kind));
      return price == null ? null : kind.count * price;
    });
    const cost =
      row.valid && days && parts.every((part) => part !== null)
        ? parts.reduce<number>((total, part) => total + (part ?? 0), 0) *
          Number(row.scenario.runs) *
          days
        : null;
    return { ...row, jobsPerReport, jobsPerDay, cost };
  });
  const ready =
    predictions.length > 0 && predictions.every((row) => row.valid) && days > 0;
  const daily = predictions.reduce((total, row) => total + row.jobsPerDay, 0);
  const total =
    ready && predictions.every(({ cost }) => cost !== null)
      ? predictions.reduce((sum, { cost }) => sum + (cost ?? 0), 0)
      : null;

  return (
    <section
      className="panel stack budget-calculator"
      aria-labelledby="budget-title"
    >
      <header className="stack compact">
        <h2 id="budget-title">Бюджет 2Captcha на месяц</h2>
        <p>
          Выберите профили и укажите, сколько раз в день будете запускать каждый
          отчёт.
        </p>
      </header>
      <ErrorNotice>{error}</ErrorNotice>
      <div className="budget-overview">
        <label>
          Расчётный месяц
          <input
            type="month"
            value={month}
            onChange={(event) => setMonth(event.target.value)}
          />
        </label>
        <dl className="budget-totals" aria-live="polite">
          <div>
            <dt>Заданий в день</dt>
            <dd>{ready ? number.format(daily) : "—"}</dd>
          </div>
          <div>
            <dt>Заданий за месяц{days ? ` · ${days} дн.` : ""}</dt>
            <dd>{ready ? number.format(daily * days) : "—"}</dd>
          </div>
          <div>
            <dt>Расход за месяц</dt>
            <dd>{total === null ? "—" : `${money.format(total)} USD`}</dd>
          </div>
        </dl>
      </div>
      {profiles?.length === 0 && (
        <p>Нет доступных активных профилей с запросами.</p>
      )}
      {profiles === undefined && !error && (
        <p role="status">Загружаем профили…</p>
      )}
      {!!profiles?.length && (
        <fieldset className="budget-profile-picker">
          <legend>Профили для расчёта</legend>
          <div className="actions">
            <button
              type="button"
              className="outline"
              disabled={selected.size === profiles.length}
              onClick={chooseAll}
            >
              Выбрать все
            </button>
            <button
              type="button"
              className="outline"
              disabled={!selected.size}
              onClick={() => setSelected(new Map())}
            >
              Снять все
            </button>
          </div>
          {groupProfiles(profiles).map(([group, members]) => (
            <details key={group} open>
              <summary>{group || "Без группы"}</summary>
              <div className="check-list">
                {members.map((profile) => (
                  <label key={profile.id}>
                    <input
                      type="checkbox"
                      checked={selected.has(profile.id)}
                      onChange={(event) =>
                        choose(profile, event.target.checked)
                      }
                    />
                    <span>
                      {profile.name} <small>· {profile.queryCount} запр.</small>
                    </span>
                  </label>
                ))}
              </div>
            </details>
          ))}
        </fieldset>
      )}
      {!!profiles?.length && (
        <fieldset className="budget-scenario stack">
          <legend>Настройки для всех профилей</legend>
          <div className="budget-fields">
            <label>
              Общий режим
              <select
                value={shared.mode}
                onChange={(event) =>
                  editShared(
                    "mode",
                    event.target.value as SharedScenario["mode"],
                  )
                }
              >
                <option value="">Максимум по профилю</option>
                {modes.map((mode) => (
                  <option value={mode} key={mode}>
                    {modeLabels[mode]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Общий тип поиска
              <select
                value={shared.searchType}
                onChange={(event) =>
                  editShared(
                    "searchType",
                    event.target.value as SharedScenario["searchType"],
                  )
                }
              >
                <option value="">Максимум по профилю</option>
                {searchTypes.map((type) => (
                  <option value={type} key={type}>
                    {apiLabels[type]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Запросов на профиль
              <input
                type="number"
                min="1"
                placeholder="Все запросы"
                value={shared.queries}
                onChange={(event) => editShared("queries", event.target.value)}
              />
            </label>
            <label>
              Страниц для всех
              <input
                type="number"
                min="1"
                max="10"
                value={shared.pages}
                onChange={(event) => editShared("pages", event.target.value)}
              />
            </label>
            <label>
              Отчётов в день для всех
              <input
                type="number"
                min="1"
                value={shared.runs}
                onChange={(event) => editShared("runs", event.target.value)}
              />
            </label>
          </div>
        </fieldset>
      )}
      {predictions.map(
        ({ profile, scenario, aiOnly, valid, jobsPerReport, cost }) => (
          <fieldset className="budget-scenario stack" key={profile.id}>
            <legend>{profile.name}</legend>
            <div className="budget-fields">
              <label>
                Режим
                <select
                  value={scenario.mode}
                  onChange={(event) =>
                    edit(profile, {
                      mode: event.target.value as Scenario["mode"],
                    })
                  }
                >
                  {availableModes(profile).map((mode) => (
                    <option key={mode} value={mode}>
                      {modeLabels[mode]}
                    </option>
                  ))}
                </select>
              </label>
              {scenario.mode !== "2captcha_scrape" && (
                <label>
                  Тип поиска
                  <select
                    value={scenario.searchType}
                    onChange={(event) =>
                      edit(profile, {
                        searchType: event.target
                          .value as Scenario["searchType"],
                      })
                    }
                  >
                    {searchTypes
                      .filter((type) =>
                        profile.monitoring.searchTypes.includes(type),
                      )
                      .map((type) => (
                        <option key={type} value={type}>
                          {apiLabels[type]}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <label>
                Запросов за отчёт · из {profile.queryCount}
                <input
                  type="number"
                  min="1"
                  max={profile.queryCount}
                  value={scenario.queries}
                  onChange={(event) =>
                    edit(profile, { queries: event.target.value })
                  }
                />
              </label>
              <label>
                Страниц на запрос
                <input
                  type="number"
                  min="1"
                  max="10"
                  disabled={aiOnly}
                  value={aiOnly ? "1" : scenario.pages}
                  onChange={(event) =>
                    edit(profile, { pages: event.target.value })
                  }
                />
              </label>
              <label>
                Отчётов в день
                <input
                  type="number"
                  min="1"
                  value={scenario.runs}
                  onChange={(event) =>
                    edit(profile, { runs: event.target.value })
                  }
                />
              </label>
            </div>
            {profile.monitoring.withAi &&
              scenario.mode !== "2captcha_scrape" &&
              ["web", "web_news"].includes(scenario.searchType) && (
                <div className="check-list budget-ai">
                  <label>
                    <input
                      type="checkbox"
                      checked={scenario.withAi}
                      onChange={(event) =>
                        edit(profile, { withAi: event.target.checked })
                      }
                    />{" "}
                    AI Overview
                  </label>
                </div>
              )}
            <p className="budget-subtotal">
              {valid
                ? `${number.format(jobsPerReport)} заданий на отчёт${cost === null ? "" : ` · ${money.format(cost)} USD за месяц`}`
                : "Проверьте число запросов, страниц и запусков."}
            </p>
          </fieldset>
        ),
      )}
      {!!prices.length && (
        <section className="stack">
          <h3>Стоимость заданий</h3>
          {canReadHistory && (
            <p className="muted">
              Цены берутся из{" "}
              <a href="#provider-stats">загруженной истории 2Captcha</a>. Их
              можно заменить для этого расчёта.
            </p>
          )}
          <div className="budget-fields">
            {prices.map(({ key, kind, automatic }) => (
              <div className="stack compact budget-price" key={key}>
                <label>
                  {sourceNames[kind.source]} · {kind.pages} стр.
                  {kind.withAi && " · AI Overview"}
                  <input
                    inputMode="decimal"
                    aria-label={`${sourceNames[kind.source]}, ${kind.pages} стр.${kind.withAi ? ", AI Overview" : ""}, USD за задание`}
                    value={
                      overrides[key] ??
                      automatic.value?.toLocaleString("ru-RU", {
                        maximumFractionDigits: 12,
                        useGrouping: false,
                      }) ??
                      ""
                    }
                    onChange={(event) =>
                      setOverrides((previous) => ({
                        ...previous,
                        [key]: event.target.value,
                      }))
                    }
                    placeholder="USD за задание"
                  />
                </label>
                <small className="muted">
                  {overrides[key] === undefined
                    ? automatic.text
                    : "Цена для этого расчёта"}
                </small>
              </div>
            ))}
          </div>
          {Object.keys(overrides).length > 0 && (
            <button
              className="outline"
              type="button"
              onClick={() => setOverrides({})}
            >
              Вернуть цены из истории
            </button>
          )}
        </section>
      )}
    </section>
  );
}
