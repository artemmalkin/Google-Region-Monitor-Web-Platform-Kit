import { useState, type FormEvent } from "react";
import { isGoogleNewsUrl } from "../../../browser-extension/rss-url.mjs";
import { ApiError, messageFor, write } from "./api";
import { ErrorNotice, useAction } from "./security-ui";
import { useSnapshot } from "./system-panels";

type Proxy = {
  mode: string;
  protocol: string;
  host: string;
  username: string;
  hasPassword: boolean;
  firstPort: number;
  lastPort: number;
  attempts: number;
  timeoutMs: number;
  cooldownSeconds: number;
  rotation: string;
};

type ProxyTest = {
  port: number;
  status: number | null;
  durationMs: number;
  error: string | null;
};
const proxyErrors: Record<string, string> = {
  RSS_PROXY_AUTH:
    "Прокси отклонил авторизацию. Проверьте логин, пароль и разрешённые IP.",
  RSS_PROXY_CONNECT:
    "Не удалось открыть туннель. Проверьте адрес, порт и тип подключения.",
  RSS_PROXY_TEST_FAILED: "Не удалось получить ответ через этот порт.",
};

function ProxyForm({ settings }: { settings: Proxy }) {
  const [saved, setSaved] = useState(settings);
  const [mode, setMode] = useState(settings.mode);
  const [test, setTest] = useState<ProxyTest>();
  const [notice, setNotice] = useState("");
  const action = useAction();
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setNotice("");
    void action.run(async () => {
      const result = await write<Proxy>("admin/rss/proxy", "PUT", {
        mode,
        protocol: fields.get("protocol"),
        host: fields.get("host"),
        username: fields.get("username"),
        password: fields.get("password"),
        clearPassword: fields.has("clearPassword"),
        firstPort: Number(fields.get("firstPort")),
        lastPort: Number(fields.get("lastPort")),
        attempts: Number(fields.get("attempts")),
        timeoutMs: Number(fields.get("timeoutMs")) * 1000,
        cooldownSeconds: Number(fields.get("cooldownSeconds")),
        rotation: fields.get("rotation"),
      });
      setSaved(result);
      setTest(undefined);
      const password = form.elements.namedItem("password");
      if (password instanceof HTMLInputElement) password.value = "";
      const clear = form.elements.namedItem("clearPassword");
      if (clear instanceof HTMLInputElement) clear.checked = false;
      setNotice(
        "Настройки сохранены. Worker применит их со следующей пачки сканирования.",
      );
    });
  }
  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const port = Number(new FormData(event.currentTarget).get("port"));
    setTest(undefined);
    void action.run(async () =>
      setTest(await write<ProxyTest>("admin/rss/proxy/test", "POST", { port })),
    );
  }
  return (
    <div className="stack">
      <ErrorNotice>{action.error}</ErrorNotice>
      <form className="stack compact" onSubmit={save} autoComplete="off">
        <div className="field-grid">
          <label>
            Подключение обычных RSS-лент
            <select
              value={mode}
              onChange={(event) => setMode(event.target.value)}
            >
              <option value="direct">Напрямую</option>
              <option value="direct_then_proxy">
                Напрямую, при сетевой ошибке через прокси
              </option>
              <option value="proxy">Только через прокси</option>
            </select>
          </label>
          <label>
            Адрес прокси
            <input
              name="host"
              defaultValue={settings.host}
              placeholder="Имя сервера или IP"
              required={mode !== "direct"}
            />
          </label>
          <label>
            Протокол до прокси
            <select name="protocol" defaultValue={settings.protocol}>
              <option value="http">HTTP CONNECT</option>
              <option value="https">HTTPS CONNECT</option>
            </select>
          </label>
          <label>
            Логин прокси
            <input
              name="username"
              defaultValue={settings.username}
              maxLength={250}
            />
          </label>
          <label>
            Пароль прокси
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              maxLength={512}
              placeholder={
                saved.hasPassword
                  ? "Пароль сохранён"
                  : "Если прокси требует пароль"
              }
            />
          </label>
          <label>
            <span>
              <input type="checkbox" name="clearPassword" /> Удалить сохранённый
              пароль
            </span>
          </label>
          <label>
            Начальный порт
            <input
              type="number"
              name="firstPort"
              defaultValue={settings.firstPort}
              min={1}
              max={65535}
              required
            />
          </label>
          <label>
            Конечный порт
            <input
              type="number"
              name="lastPort"
              defaultValue={settings.lastPort}
              min={1}
              max={65535}
              required
            />
          </label>
          <label>
            Смена порта
            <select name="rotation" defaultValue={settings.rotation}>
              <option value="domain">На каждую проверку домена</option>
              <option value="request">На каждое обращение к источнику</option>
            </select>
          </label>
          <label>
            Попыток через прокси на запрос
            <input
              type="number"
              name="attempts"
              defaultValue={settings.attempts}
              min={1}
              max={3}
              required
            />
          </label>
          <label>
            Тайм-аут попытки, секунд
            <input
              type="number"
              name="timeoutMs"
              defaultValue={settings.timeoutMs / 1000}
              min={2}
              max={12}
              required
            />
          </label>
          <label>
            Пауза ошибочного порта, секунд
            <input
              type="number"
              name="cooldownSeconds"
              defaultValue={settings.cooldownSeconds}
              min={15}
              max={3600}
              required
            />
          </label>
        </div>
        <p className="muted">
          Для Proxy Master укажите сервер из кабинета и диапазон портов. Google
          Новости используют сохранённый прокси независимо от режима остальных
          RSS-источников.
        </p>
        <div className="actions">
          <button disabled={action.busy}>Сохранить настройки прокси</button>
        </div>
        {notice && <p role="status">{notice}</p>}
      </form>
      {saved.host && (
        <form
          className="stack compact"
          onSubmit={check}
          key={saved.firstPort + ":" + saved.lastPort}
        >
          <div className="actions">
            <label>
              Порт для проверки сохранённого пула
              <input
                name="port"
                type="number"
                min={saved.firstPort}
                max={saved.lastPort}
                defaultValue={saved.firstPort}
                required
              />
            </label>
            <button type="submit" className="outline" disabled={action.busy}>
              Проверить подключение
            </button>
          </div>
          {test && (
            <p role="status">
              Порт {test.port} ·{" "}
              {test.error
                ? (proxyErrors[test.error] ?? proxyErrors.RSS_PROXY_TEST_FAILED)
                : "HTTP " + test.status + " · " + test.durationMs + " мс"}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

export function RssProxyPanel() {
  const [open, setOpen] = useState(false);
  const snapshot = useSnapshot<Proxy>(open ? "admin/rss/proxy" : null, 0);
  return (
    <details
      className="system-detail"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Прокси для сканирования RSS</summary>
      <ErrorNotice>{snapshot?.error}</ErrorNotice>
      {snapshot?.data ? (
        <ProxyForm settings={snapshot.data} />
      ) : (
        <p>Загружаем настройки…</p>
      )}
    </details>
  );
}

type FeedProbeResult = {
  route: "direct" | "extension" | "proxy";
  port: number | null;
  status: number | null;
  durationMs: number;
  finalUrl: string | null;
  items: number | null;
  titles: string[];
  error: string | null;
  browserFailure?: {
    reason: "timeout" | "network" | "redirect" | "too_large";
    timeoutMs: number;
    networkCode?: string;
  };
};

const feedTestErrors: Record<string, string> = {
  ...proxyErrors,
  RSS_TIMEOUT: "Истекло время ожидания.",
  RSS_PROXY_UNAVAILABLE: "Прокси для проверки не настроен.",
  RSS_BROWSER_DISABLED:
    "Включите «Сканирование RSS через расширения» в настройках RSS.",
  RSS_BROWSER_OFFLINE:
    "Сейчас нет подключённых расширений с разрешением на RSS.",
  RSS_GOOGLE_NEWS_PROXY_ONLY:
    "Ленты Google Новостей загружаются через прокси RSS.",
  RSS_BROWSER_UNSUPPORTED_URL:
    "Для расширения нужен публичный HTTPS-адрес ленты. Поддерживается параметр RSS WordPress.",
  RSS_BROWSER_DNS: "Не удалось подтвердить, что адрес источника публичный.",
  RSS_BROWSER_TIMEOUT: "Расширение не вернуло результат вовремя.",
  RSS_BROWSER_REQUEST_FAILED: "Расширение не смогло прочитать ответ источника.",
  RSS_PROBE_FAILED: "Не удалось получить ответ от источника.",
  RSS_SOURCE_UNAVAILABLE: "Источник RSS временно недоступен и вернул HTTP 503.",
  INVALID_FEED:
    "Источник ответил, но в ответе нет распознаваемой ленты RSS, Atom или JSON Feed.",
};

function feedProbeError(result: FeedProbeResult) {
  const failure = result.browserFailure;
  if (failure?.reason === "timeout")
    return `Chrome не получил ленту за ${(failure.timeoutMs / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} с.`;
  if (failure?.reason === "network")
    return failure.networkCode
      ? `Chrome сообщил о сетевой ошибке ${failure.networkCode}.`
      : "Chrome прервал запрос к источнику из-за сетевой ошибки.";
  if (failure?.reason === "redirect")
    return "Источник перенаправил запрос на другой адрес ленты.";
  if (failure?.reason === "too_large")
    return "Лента превысила лимит размера ответа для расширения.";
  return feedTestErrors[result.error ?? ""] ?? feedTestErrors.RSS_PROBE_FAILED;
}

function FeedProbeForm() {
  const snapshot = useSnapshot<Proxy>("admin/rss/proxy", 15_000);
  const pool = snapshot?.data?.host ? snapshot.data : undefined;
  const [url, setUrl] = useState("");
  const [route, setRoute] = useState("direct");
  const [results, setResults] = useState<FeedProbeResult[]>();
  const action = useAction();
  const googleNews = isGoogleNewsUrl(url.trim());
  const activeRoute = googleNews ? "proxy" : route;
  const useProxy =
    activeRoute === "proxy" || activeRoute === "both" || activeRoute === "all";
  const useExtension = activeRoute === "extension" || activeRoute === "all";
  const browser = useSnapshot<{ enabled: boolean; online: number }>(
    useExtension ? "admin/rss/browser" : null,
    10_000,
  );
  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setResults(undefined);
    void action.run(
      async () => {
        setResults(
          await write<FeedProbeResult[]>("admin/rss/feeds/test", "POST", {
            url: fields.get("url"),
            route: activeRoute,
            ...(pool && useProxy && { port: Number(fields.get("port")) }),
          }),
        );
      },
      (error) =>
        error instanceof ApiError && error.status === 503
          ? "Сервер Google Region Monitor временно не может выполнить проверку RSS."
          : messageFor(error),
    );
  }
  return (
    <div className="stack compact">
      <ErrorNotice>{action.error || snapshot?.error}</ErrorNotice>
      <form className="stack compact" onSubmit={check}>
        <label>
          URL RSS, Atom или JSON Feed
          <input
            name="url"
            type="url"
            placeholder="https://example.com/feed.xml"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            required
            maxLength={4096}
          />
        </label>
        <div className="field-grid">
          <label>
            Способ проверки
            <select
              value={activeRoute}
              onChange={(event) => setRoute(event.target.value)}
              disabled={action.busy || googleNews}
            >
              <option value="direct">Напрямую</option>
              <option value="proxy" disabled={!pool}>
                Через прокси
              </option>
              <option value="extension">Через расширение</option>
              <option value="both" disabled={!pool}>
                Сравнить напрямую и через прокси
              </option>
              <option value="all">Сравнить три способа</option>
            </select>
          </label>
          {pool && useProxy && (
            <label>
              Порт прокси
              <input
                name="port"
                type="number"
                key={pool.firstPort + ":" + pool.lastPort}
                min={pool.firstPort}
                max={pool.lastPort}
                defaultValue={pool.firstPort}
                required
              />
            </label>
          )}
        </div>
        {googleNews && pool && (
          <p className="muted">{feedTestErrors.RSS_GOOGLE_NEWS_PROXY_ONLY}</p>
        )}
        {snapshot?.data && !pool && (activeRoute === "direct" || useProxy) && (
          <p className="muted">
            Для проверки через прокси сначала сохраните адрес пула в настройках
            RSS.
          </p>
        )}
        {useExtension && browser?.data && (
          <p className="muted">
            {browser.data.enabled
              ? "Расширений на связи для RSS · " + browser.data.online
              : feedTestErrors.RSS_BROWSER_DISABLED}
          </p>
        )}
        <div className="actions">
          <button
            type="submit"
            disabled={
              action.busy || (useProxy && activeRoute !== "all" && !pool)
            }
          >
            {action.busy ? "Проверяем…" : "Проверить ленту"}
          </button>
        </div>
      </form>
      {results && (
        <div className="field-grid" aria-live="polite">
          {results.map((result) => (
            <div className="system-detail stack compact" key={result.route}>
              <strong>
                {result.route === "direct"
                  ? "Напрямую"
                  : result.route === "extension"
                    ? "Через расширение"
                    : "Через прокси" +
                      (result.port ? " · порт " + result.port : "")}
              </strong>
              <span>
                {result.status === null
                  ? "HTTP-ответ не получен"
                  : "HTTP " + result.status}{" "}
                · {result.durationMs} мс
              </span>
              {result.error && <span>{feedProbeError(result)}</span>}
              {result.items !== null && (
                <span>Лента прочитана · записей {result.items}</span>
              )}
              {result.finalUrl && (
                <span className="rss-probe-url">
                  Конечный URL {result.finalUrl}
                </span>
              )}
              {result.titles.length > 0 && (
                <ul>
                  {result.titles.map((title, index) => (
                    <li key={index}>{title}</li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function RssFeedTestPanel() {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="system-detail"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Проверить RSS по URL</summary>
      {open && <FeedProbeForm />}
    </details>
  );
}

type TrafficDay = {
  day: string;
  route: string;
  bytes: number;
  bodyBytes: number;
  requests: number;
  networkErrors: number;
};

function bytesLabel(bytes: number) {
  const scale =
    bytes >= 1_000_000_000
      ? 1_000_000_000
      : bytes >= 1_000_000
        ? 1_000_000
        : bytes >= 1000
          ? 1000
          : 1;
  return (
    new Intl.NumberFormat("ru", { maximumFractionDigits: 2 }).format(
      bytes / scale,
    ) +
    " " +
    { 1: "Б", 1000: "КБ", 1000000: "МБ", 1000000000: "ГБ" }[scale]
  );
}

export function RssTrafficPanel() {
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState(7);
  const snapshot = useSnapshot<TrafficDay[]>(
    open ? "admin/rss/traffic" : null,
    30_000,
  );
  const today = new Date();
  const start = new Date(today);
  start.setUTCDate(start.getUTCDate() - period + 1);
  const rows =
    snapshot?.data?.filter(
      ({ day }) => day >= start.toISOString().slice(0, 10),
    ) ?? [];
  const days = new Map<string, TrafficDay[]>();
  for (const row of rows) {
    const current = days.get(row.day) ?? [];
    current.push(row);
    days.set(row.day, current);
  }
  const sum = (route: string) =>
    rows
      .filter((row) => row.route === route)
      .reduce((total, row) => total + row.bytes, 0);
  return (
    <details
      className="system-detail"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Трафик сканирования RSS</summary>
      <div className="stack compact">
        <ErrorNotice>{snapshot?.error}</ErrorNotice>
        <label>
          Период (UTC)
          <select
            value={period}
            onChange={(event) => setPeriod(Number(event.target.value))}
          >
            <option value={1}>Сегодня</option>
            <option value={7}>Последние 7 дней</option>
            <option value={30}>Последние 30 дней</option>
          </select>
        </label>
        {snapshot?.data && (
          <>
            <p>
              Всего{" "}
              <strong>
                {bytesLabel(sum("direct") + sum("extension") + sum("proxy"))}
              </strong>{" "}
              · напрямую {bytesLabel(sum("direct"))} · через расширения{" "}
              {bytesLabel(sum("extension"))} · через прокси{" "}
              {bytesLabel(sum("proxy"))}
            </p>
            {days.size ? (
              <div className="rss-traffic-table">
                <table>
                  <thead>
                    <tr>
                      <th>Дата</th>
                      <th>Напрямую</th>
                      <th>Через расширения</th>
                      <th>Через прокси</th>
                      <th>Запросы</th>
                      <th>Ошибки сети и чтения</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...days].map(([day, entries]) => (
                      <tr key={day}>
                        <td>{day}</td>
                        <td>
                          {bytesLabel(
                            entries.find((row) => row.route === "direct")
                              ?.bytes ?? 0,
                          )}
                        </td>
                        <td>
                          {bytesLabel(
                            entries.find((row) => row.route === "extension")
                              ?.bytes ?? 0,
                          )}
                        </td>
                        <td>
                          {bytesLabel(
                            entries.find((row) => row.route === "proxy")
                              ?.bytes ?? 0,
                          )}
                        </td>
                        <td>
                          {entries.reduce(
                            (total, row) => total + row.requests,
                            0,
                          )}
                        </td>
                        <td>
                          {entries.reduce(
                            (total, row) => total + row.networkErrors,
                            0,
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>
                За этот период данных пока нет. Учёт начинается после установки
                обновления.
              </p>
            )}
          </>
        )}
        <p className="muted">
          Учитываются полученные тела ответов в исходном размере и
          приблизительный объём HTTP-заголовков. Для расширений при отсутствии
          Content-Length используется размер прочитанного тела. Служебный трафик
          сети и прокси, GDELT и ручные проверки подключения в этот счётчик не
          входят.
        </p>
      </div>
    </details>
  );
}
