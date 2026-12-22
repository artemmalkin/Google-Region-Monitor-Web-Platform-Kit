import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { Pagination, type Page } from "./pagination";
import { CountryChoices, countryName } from "./profile-choices";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

const path = "admin/rss";
const zones = [
  ...new Set([
    "UTC",
    "Europe/Moscow",
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(Intl.supportedValuesOf?.("timeZone") ?? []),
  ]),
];
type Settings = {
  enabled: boolean;
  intervalMins: number;
  retentionDays: number;
  timezone: string;
};
type Country = {
  country: string;
  active: boolean;
  enabled: boolean;
  override: boolean | null;
};
type Feed = {
  domain: string;
  country: string;
  rss: {
    url: string | null;
    manual: boolean;
    enabled: boolean;
    nextAt: string;
    checkedAt: string | null;
    successAt: string | null;
    lastError: string | null;
    _count: { articles: number };
  } | null;
};
const errors: Record<string, string> = {
  FEED_NOT_FOUND: "В доступных местах лента не найдена",
  INVALID_FEED: "Адрес не вернул RSS, Atom или JSON Feed",
  RSS_NETWORK: "Не удалось подключиться к источнику",
  RSS_TIMEOUT: "Источник не успел ответить",
  RSS_REFRESH_FAILED: "Ленту не удалось обновить",
};

function FeedEditor({ row, onSaved }: { row: Feed; onSaved(): void }) {
  const action = useAction();
  const [manual, setManual] = useState(row.rss?.manual ?? false);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void action.run(async () => {
      await write(path + "/feeds/" + encodeURIComponent(row.domain), "PUT", {
        enabled: fields.has("enabled"),
        url: manual ? String(fields.get("url")) : "",
      });
      onSaved();
    });
  }
  return (
    <li className="stack">
      <details className="stack compact">
        <summary>
          {row.domain} · {countryName(row.country)}
        </summary>
        {row.rss?.url && (
          <a href={row.rss.url} target="_blank" rel="noreferrer">
            {row.rss.url}
          </a>
        )}
        <p className="muted">
          {row.rss?.lastError
            ? (errors[row.rss.lastError] ?? row.rss.lastError)
            : row.rss?.successAt
              ? "Обновлено " + dateLabel(row.rss.successAt)
              : "Ожидает проверки"}
          {row.rss && ` · Статей в кэше: ${row.rss._count.articles}`}
        </p>
        <form className="stack" onSubmit={save}>
          <label>
            Адрес ленты
            <select
              aria-label="Адрес ленты"
              value={manual ? "manual" : "auto"}
              onChange={(event) => setManual(event.target.value === "manual")}
            >
              <option value="auto">Найти автоматически</option>
              <option value="manual">Указать вручную</option>
            </select>
          </label>
          {manual && (
            <label>
              URL ленты
              <input
                name="url"
                type="url"
                placeholder="https://example.org/rss.xml"
                maxLength={4096}
                defaultValue={row.rss?.url ?? ""}
                required
              />
            </label>
          )}
          <div className="check-list">
            <label>
              <input
                name="enabled"
                type="checkbox"
                defaultChecked={row.rss?.enabled ?? true}
              />{" "}
              Сканировать источник
            </label>
          </div>
          <ErrorNotice>{action.error}</ErrorNotice>
          <div className="actions">
            <button type="submit" disabled={action.busy}>
              Сохранить источник
            </button>
          </div>
        </form>
      </details>
    </li>
  );
}

export function RssPanel() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{
    settings: Settings;
    countries: Country[];
  }>();
  const [feeds, setFeeds] = useState<Page<Feed>>();
  const [offset, setOffset] = useState(0);
  const [country, setCountry] = useState("");
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const action = useAction();
  const refresh = () => setRevision((value) => value + 1);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<typeof data>(path, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setData(value);
          setError("");
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [open, revision]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({
        q: query,
        country,
        offset: String(offset),
      });
      void api<Page<Feed>>(path + "/feeds?" + params, {
        signal: controller.signal,
      })
        .then((value) => {
          if (!controller.signal.aborted) {
            setFeeds(value);
            setError("");
          }
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setError(messageFor(failure));
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, country, query, offset, revision]);

  function updateSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void action.run(async () => {
      await write(path, "PUT", {
        enabled: fields.has("enabled"),
        intervalMins: Number(fields.get("intervalMins")),
        retentionDays: Number(fields.get("retentionDays")),
        timezone: fields.get("timezone"),
      });
      refresh();
    });
  }
  const settings = data?.settings;
  const rule = data?.countries.find((item) => item.country === country);
  return (
    <details
      className="panel stack"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>RSS-ленты СМИ</summary>
      {open && (
        <>
          <ErrorNotice>{error || action.error}</ErrorNotice>
          {settings && (
            <form className="stack" onSubmit={updateSettings}>
              <div className="check-list">
                <label>
                  <input
                    type="checkbox"
                    name="enabled"
                    defaultChecked={settings.enabled}
                  />{" "}
                  Включить RSS
                </label>
              </div>
              <div className="field-grid">
                <label>
                  Интервал проверки, минут
                  <input
                    type="number"
                    name="intervalMins"
                    defaultValue={settings.intervalMins}
                    min={5}
                    max={10080}
                    required
                  />
                </label>
                <label>
                  Дней хранения, включая сегодня
                  <input
                    type="number"
                    name="retentionDays"
                    defaultValue={settings.retentionDays}
                    min={1}
                    max={365}
                    required
                  />
                </label>
                <label>
                  Часовой пояс RSS
                  <select name="timezone" defaultValue={settings.timezone}>
                    {[...new Set([settings.timezone, ...zones])].map((zone) => (
                      <option key={zone}>{zone}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="actions">
                <button type="submit" disabled={action.busy}>
                  Сохранить настройки RSS
                </button>
              </div>
            </form>
          )}
          <section className="stack">
            <h3>Источники по странам</h3>
            <div className="field-grid">
              <label>
                Страна
                <select
                  aria-label="Страна"
                  value={country}
                  onChange={(event) => {
                    setCountry(event.target.value);
                    setOffset(0);
                  }}
                >
                  <option value="">Все страны</option>
                  <CountryChoices current={country} />
                </select>
              </label>
              {country && (
                <label>
                  Сканирование страны
                  <select
                    aria-label="Сканирование страны"
                    value={
                      rule?.override == null
                        ? "auto"
                        : rule.override
                          ? "on"
                          : "off"
                    }
                    disabled={action.busy || !data}
                    onChange={(event) => {
                      const mode = event.target.value;
                      void action.run(async () => {
                        await write(path + "/countries/" + country, "PUT", {
                          enabled: mode === "auto" ? null : mode === "on",
                        });
                        refresh();
                      });
                    }}
                  >
                    <option value="auto">
                      По активным профилям (
                      {rule?.active ? "включено" : "выключено"})
                    </option>
                    <option value="on">Включить</option>
                    <option value="off">Выключить</option>
                  </select>
                </label>
              )}
              <label>
                Найти домен
                <input
                  type="search"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setOffset(0);
                  }}
                />
              </label>
            </div>
            <div className="actions">
              <button className="outline" type="button" onClick={refresh}>
                Обновить список
              </button>
            </div>
            {feeds?.items.length === 0 && <p>Источники не найдены.</p>}
            <ul className="record-list">
              {feeds?.items.map((row) => (
                <FeedEditor
                  key={row.domain + ":" + row.rss?.nextAt}
                  row={row}
                  onSaved={refresh}
                />
              ))}
            </ul>
            {feeds && (
              <Pagination
                offset={offset}
                nextOffset={feeds.nextOffset}
                onChange={setOffset}
              />
            )}
          </section>
        </>
      )}
    </details>
  );
}
