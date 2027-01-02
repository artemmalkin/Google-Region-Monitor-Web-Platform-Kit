import { useEffect, useState, type FormEvent } from "react";
import {
  googleNewsPeriods,
  type GoogleNewsPeriod,
} from "../../../packages/core/src/rss/google-news-period";
import { api, messageFor, write } from "./api";
import { Pagination, type Page } from "./pagination";
import { CountryChoices, countryName } from "./profile-choices";
import { ErrorNotice, useAction } from "./security-ui";
import { RssBrowserPanel } from "./rss-browser-ui";
import { useSessionSelection } from "./session-selection";
import {
  RssActivityContents,
  rssErrors,
  rssPhase,
  systemDate,
  useSnapshot,
} from "./system-panels";

import {
  RssFeedTestPanel,
  RssProxyPanel,
  RssTrafficPanel,
} from "./rss-network-ui";

const path = "admin/rss";
const googleNewsPeriodLabels: Record<GoogleNewsPeriod, string> = {
  latest: "Последние доступные",
  "1h": "За последний час",
  "6h": "За последние 6 часов",
  "12h": "За последние 12 часов",
  "1d": "За последние сутки",
  "3d": "За последние 3 дня",
  "7d": "За последние 7 дней",
  "30d": "За последние 30 дней",
};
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
  aggregatorFallback: boolean;
  googleNewsPeriod: GoogleNewsPeriod;
  gdeltEnabled: boolean;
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
    additionalUrls: string[];
    endpointErrors: Record<string, string>;
    usingAggregator: boolean;
    manual: boolean;
    enabled: boolean;
    intervalMins?: number | null;
    nextAt: string;
    checkedAt: string | null;
    successAt: string | null;
    lastError: string | null;
    failures?: number;
    phase?: string | null;
    scanStartedAt?: string | null;
    lastDurationMs?: number | null;
    lastHttpStatus?: number | null;
    lastItemCount?: number | null;
    _count: { articles: number };
  } | null;
};
type FeedArticle = {
  key: string;
  url: string | null;
  title: string;
  publishedAt: string;
};

function FeedEditor({
  row,
  eligible,
  defaultInterval,
  onSaved,
}: {
  row: Feed;
  eligible: boolean;
  defaultInterval?: number;
  onSaved(): void;
}) {
  const action = useAction();
  const rss = row.rss;
  const [manual, setManual] = useState(rss?.manual ?? false);
  const [expanded, setExpanded] = useState(false);
  const [showArticles, setShowArticles] = useState(false);
  const articles = useSnapshot<FeedArticle[]>(
    expanded && showArticles
      ? path + "/feeds/" + encodeURIComponent(row.domain) + "/articles"
      : null,
    30_000,
  );
  const phase =
    rss?.phase && Date.parse(rss.nextAt) > Date.now() ? rss.phase : null;
  const paused = !eligible || rss?.enabled === false;
  const status = phase
    ? rssPhase[phase]
    : paused
      ? rssPhase.paused
      : rss?.lastError
        ? (rssErrors[rss.lastError] ?? rss.lastError)
        : rss?.nextAt && Date.parse(rss.nextAt) > Date.now()
          ? rssPhase.scheduled
          : rssPhase.queued;
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const interval = String(fields.get("intervalMins") ?? "").trim();
    void action.run(async () => {
      await write(path + "/feeds/" + encodeURIComponent(row.domain), "PUT", {
        enabled: fields.has("enabled"),
        urls: manual
          ? String(fields.get("urls"))
              .split(/\r?\n/)
              .map((url) => url.trim())
              .filter(Boolean)
          : [],
        intervalMins: interval ? Number(interval) : null,
      });
      onSaved();
    });
  }
  return (
    <li className="stack">
      <details
        className="stack compact"
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary>
          {row.domain} · {countryName(row.country)}
          <small className="muted"> · {status}</small>
        </summary>
        {rss &&
          [rss.url, ...rss.additionalUrls].map(
            (url) =>
              url && (
                <span key={url}>
                  <a href={url} target="_blank" rel="noreferrer">
                    {url}
                  </a>
                  {rss.endpointErrors[url] &&
                    " · " +
                      (rssErrors[rss.endpointErrors[url]] ??
                        rss.endpointErrors[url])}
                </span>
              ),
          )}
        {rss?.usingAggregator && (
          <small className="muted">
            В последней проверке использован агрегатор RSS.
          </small>
        )}
        {rss?.endpointErrors.discovery && (
          <small className="muted">
            {rssErrors[rss.endpointErrors.discovery] ??
              rss.endpointErrors.discovery}
          </small>
        )}
        {rss && (
          <>
            <dl className="field-grid system-metrics">
              <div>
                <dt>Начало проверки</dt>
                <dd>{systemDate(rss.scanStartedAt)}</dd>
              </div>
              <div>
                <dt>Последняя проверка</dt>
                <dd>{systemDate(rss.checkedAt)}</dd>
              </div>
              <div>
                <dt>Последнее успешное обновление</dt>
                <dd>{systemDate(rss.successAt)}</dd>
              </div>
              <div>
                <dt>Следующая проверка</dt>
                <dd>{phase || paused ? "—" : systemDate(rss.nextAt)}</dd>
              </div>
              <div>
                <dt>Интервал сканирования</dt>
                <dd>
                  {rss.intervalMins != null
                    ? rss.intervalMins + " мин. для домена"
                    : defaultInterval !== undefined
                      ? defaultInterval + " мин. по общему графику"
                      : "По общему графику"}
                </dd>
              </div>
              <div>
                <dt>Длительность проверки</dt>
                <dd>
                  {rss.lastDurationMs == null
                    ? "—"
                    : Math.round(rss.lastDurationMs / 100) / 10 + " сек."}
                </dd>
              </div>
              <div>
                <dt>Ответ источника</dt>
                <dd>
                  {rss.lastHttpStatus === 304
                    ? "HTTP 304 · без изменений"
                    : rss.lastHttpStatus
                      ? "HTTP " + rss.lastHttpStatus
                      : "—"}
                </dd>
              </div>
              <div>
                <dt>Записей в последнем содержимом ленты</dt>
                <dd>{rss.lastItemCount ?? "—"}</dd>
              </div>
              <div>
                <dt>Статей в кэше</dt>
                <dd>{rss._count.articles}</dd>
              </div>
              <div>
                <dt>Ошибок подряд</dt>
                <dd>{rss.failures ?? "—"}</dd>
              </div>
              {rss.lastError && (
                <div>
                  <dt>Последняя ошибка</dt>
                  <dd>{rssErrors[rss.lastError] ?? rss.lastError}</dd>
                </div>
              )}
            </dl>
            <details
              className="system-detail"
              onToggle={(event) => setShowArticles(event.currentTarget.open)}
            >
              <summary>Последние статьи в кэше</summary>
              <ErrorNotice>{articles?.error}</ErrorNotice>
              {!articles && showArticles && (
                <p role="status">Загружаем статьи…</p>
              )}
              {articles?.data?.length === 0 && <p>В кэше пока нет статей.</p>}
              <ul className="record-list">
                {articles?.data?.map((article) => (
                  <li key={article.key}>
                    {article.url ? (
                      <a href={article.url} target="_blank" rel="noreferrer">
                        {article.title}
                      </a>
                    ) : (
                      <span>{article.title}</span>
                    )}
                    <small>{systemDate(article.publishedAt)}</small>
                  </li>
                ))}
              </ul>
            </details>
          </>
        )}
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
              URL лент, по одному адресу в строке
              <textarea
                name="urls"
                rows={4}
                placeholder="https://example.org/rss.xml"
                maxLength={41000}
                defaultValue={
                  rss
                    ? [rss.url, ...rss.additionalUrls]
                        .filter(Boolean)
                        .join("\n")
                    : ""
                }
                required
              />
            </label>
          )}
          <label>
            Индивидуальный интервал, минут
            <input
              type="number"
              name="intervalMins"
              min={5}
              max={10080}
              step={1}
              placeholder={
                defaultInterval !== undefined
                  ? "Общий: " + defaultInterval
                  : "Общий интервал"
              }
              defaultValue={rss?.intervalMins ?? ""}
            />
            <small className="muted">
              Оставьте поле пустым для общего интервала.
            </small>
          </label>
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
  const [opened, selectOpen] = useSessionSelection("rss.settings", "closed", [
    "open",
    "closed",
  ]);
  const open = opened === "open";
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
  const [poll, setPoll] = useState(0);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible")
        setPoll((previous) => previous + 1);
    }, 15_000);
    return () => clearInterval(timer);
  }, [open]);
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
  }, [open, country, query, offset, revision, poll]);

  function updateSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void action.run(async () => {
      await write(path, "PUT", {
        enabled: fields.has("enabled"),
        aggregatorFallback: fields.has("aggregatorFallback"),
        googleNewsPeriod: fields.get("googleNewsPeriod"),
        gdeltEnabled: fields.has("gdeltEnabled"),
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
      open={open}
      onToggle={(event) =>
        selectOpen(event.currentTarget.open ? "open" : "closed")
      }
    >
      <summary>RSS-ленты СМИ</summary>
      {open && (
        <>
          <ErrorNotice>{error || action.error}</ErrorNotice>
          <RssActivityContents />
          <RssTrafficPanel />
          <RssBrowserPanel />
          <RssProxyPanel />
          <RssFeedTestPanel />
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
                <label>
                  <input
                    type="checkbox"
                    name="aggregatorFallback"
                    defaultChecked={settings.aggregatorFallback}
                  />{" "}
                  Искать недоступные ленты в Google Новостях и Feedly
                </label>
                <label>
                  <input
                    type="checkbox"
                    name="gdeltEnabled"
                    defaultChecked={settings.gdeltEnabled}
                  />{" "}
                  Включить GDELT Web NGrams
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
                  Период поиска в Google Новостях
                  <select
                    name="googleNewsPeriod"
                    defaultValue={settings.googleNewsPeriod}
                  >
                    {googleNewsPeriods.map((period) => (
                      <option key={period} value={period}>
                        {googleNewsPeriodLabels[period]}
                      </option>
                    ))}
                  </select>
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
                  key={row.domain}
                  row={row}
                  defaultInterval={settings?.intervalMins}
                  eligible={Boolean(
                    settings?.enabled &&
                    data?.countries.some(
                      (item) => item.country === row.country && item.enabled,
                    ),
                  )}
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
