import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, messageFor, write } from "./api";
import { Pagination, type Page } from "./pagination";
import { CountryChoices } from "./profile-choices";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

const base = "admin/media-regionality";
type Settings = {
  enabled: boolean;
  automatic: boolean;
  batchSize: number;
  strategy: string;
  proxyHost: string;
  proxyUser: string;
  proxyFirst: number;
  proxyLast: number;
  hasProxyPassword: boolean;
};
type Provider = {
  id: string;
  name: string;
  kind: string;
  endpoint: string;
  model: string;
  enabled: boolean;
  viaProxy: boolean;
  priority: number;
  lastError: string | null;
  hasApiKey: boolean;
};
type Configuration = {
  settings: Settings;
  providers: Provider[];
  testDomain: string;
};
type Domain = {
  domain: string;
  rss?: { url: string | null; additionalUrls?: string[] } | null;
  kind: string;
  country: string | null;
  dueAt: string | null;
  updatedAt: string;
  lastError: string | null;
};

function ProviderForm({
  provider,
  testDomain,
  onSaved,
}: {
  provider?: Provider;
  testDomain?: string;
  onSaved(): void;
}) {
  const [kind, setKind] = useState(provider?.kind ?? "chatinfinity");
  const [clearApiKey, setClearApiKey] = useState(false);
  const infinity = kind === "chatinfinity";
  const hasSavedKey = provider?.kind === kind && provider.hasApiKey;
  const action = useAction();
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      await write(
        base + "/providers" + (provider ? "/" + provider.id : ""),
        provider ? "PUT" : "POST",
        {
          kind,
          name: String(fields.get("name")),
          model: String(fields.get("model")),
          endpoint: String(fields.get("endpoint") ?? ""),
          enabled: fields.has("enabled"),
          viaProxy: fields.has("viaProxy"),
          priority: Number(fields.get("priority")),
          apiKey: clearApiKey ? null : String(fields.get("apiKey") ?? ""),
        },
      );
      const key = form.elements.namedItem("apiKey");
      if (key instanceof HTMLInputElement) key.value = "";
      setClearApiKey(false);
      onSaved();
    });
  }
  return (
    <details className="panel stack">
      <summary>{provider?.name ?? "Добавить провайдера"}</summary>
      <form className="stack" onSubmit={save}>
        <div className="field-grid">
          <label>
            Название
            <input
              name="name"
              required
              maxLength={80}
              defaultValue={provider?.name}
            />
          </label>
          <label>
            Тип API
            <select
              value={kind}
              onChange={(event) => {
                setKind(event.target.value);
                setClearApiKey(false);
              }}
            >
              <option value="chatinfinity">
                ChatInfinity через Proxy Master
              </option>
              <option value="compatible">OpenAI-совместимый API</option>
            </select>
          </label>
          {kind === "compatible" && (
            <label>
              URL метода Chat Completions
              <input
                name="endpoint"
                type="url"
                required
                placeholder="https://api.example.com/v1/chat/completions"
                defaultValue={provider?.kind === kind ? provider.endpoint : ""}
              />
            </label>
          )}
          <label>
            Модель
            <input
              name="model"
              required
              maxLength={160}
              defaultValue={provider?.model}
              placeholder="Идентификатор модели у провайдера"
            />
          </label>
          <label>
            {infinity ? "API-ключ (необязательно)" : "API-ключ"}
            <input
              name="apiKey"
              type="password"
              autoComplete="new-password"
              required={!infinity && !hasSavedKey}
              disabled={clearApiKey}
              placeholder={
                hasSavedKey
                  ? "Использовать сохранённый ключ"
                  : infinity
                    ? "Пусто для гостевого режима"
                    : undefined
              }
            />
          </label>
          <label>
            Приоритет
            <input
              name="priority"
              type="number"
              min={1}
              max={100}
              required
              defaultValue={provider?.priority ?? 10}
            />
          </label>
        </div>
        <div className="check-list">
          {infinity && hasSavedKey && (
            <label>
              <input
                type="checkbox"
                checked={clearApiKey}
                onChange={(event) => setClearApiKey(event.target.checked)}
              />{" "}
              Удалить сохранённый ключ и перейти в гостевой режим
            </label>
          )}
          <label>
            <input
              name="enabled"
              type="checkbox"
              defaultChecked={provider?.enabled ?? true}
            />{" "}
            Использовать провайдера
          </label>
          {kind !== "chatinfinity" && (
            <label>
              <input
                name="viaProxy"
                type="checkbox"
                defaultChecked={provider?.viaProxy}
              />{" "}
              Использовать Proxy Master
            </label>
          )}
        </div>
        {provider?.lastError && (
          <p>
            Последняя ошибка ·{" "}
            {requestErrorLabels[provider.lastError] ?? provider.lastError}
          </p>
        )}
        <ErrorNotice>{action.error}</ErrorNotice>
        <div className="actions">
          <button type="submit" disabled={action.busy}>
            Сохранить провайдера
          </button>
          {provider && (
            <button
              type="button"
              className="outline"
              disabled={action.busy}
              onClick={() => {
                if (!window.confirm(`Удалить провайдера «${provider.name}»?`))
                  return;
                void action.run(async () => {
                  await api(base + "/providers/" + provider.id, {
                    method: "DELETE",
                  });
                  onSaved();
                });
              }}
            >
              Удалить провайдера
            </button>
          )}
        </div>
      </form>
      {provider && testDomain && (
        <ProviderTest
          provider={provider}
          domain={testDomain}
          onFinished={onSaved}
        />
      )}
    </details>
  );
}

type TestResult =
  | {
      ok: true;
      requestId: string;
      domain: string;
      answer: { kind: string; country: string | null };
    }
  | { ok: false; error: string; retryAt?: string };

const requestErrorLabels: Record<string, string> = {
  PROVIDER_BUSY: "У провайдера уже выполняется запрос",
  PROXY_REQUIRED: "Укажите и сохраните настройки Proxy Master",
  TRANSPORT_PROXY: "Ошибка соединения через прокси",
  TRANSPORT: "Ошибка соединения с провайдером",
  INVALID_REPLY: "Модель вернула ответ в неверном формате",
  INCOMPLETE_REPLY: "Ответ модели оборвался",
  HTTP_401: "Провайдер запросил авторизацию (HTTP 401)",
  HTTP_403: "Провайдер запретил запрос (HTTP 403)",
  HTTP_429: "Провайдер ограничил частоту запросов (HTTP 429)",
};

function ProviderTest({
  provider,
  domain,
  onFinished,
}: {
  provider: Provider;
  domain: string;
  onFinished(): void;
}) {
  const action = useAction();
  const [result, setResult] = useState<TestResult>();
  return (
    <section className="stack">
      <p className="muted">
        Проверка отправит один запрос для {domain} с сохранёнными настройками.
      </p>
      <div className="actions">
        <button
          type="button"
          className="outline"
          disabled={action.busy}
          onClick={() => {
            setResult(undefined);
            void action.run(async () => {
              try {
                setResult(
                  await write<TestResult>(
                    base + "/providers/" + provider.id + "/test",
                    "POST",
                  ),
                );
              } finally {
                onFinished();
              }
            });
          }}
        >
          {action.busy ? "Ждём ответ модели…" : "Проверить подключение"}
        </button>
      </div>
      <ErrorNotice>{action.error}</ErrorNotice>
      {result?.ok && (
        <div role="status" className="stack">
          <strong>Модель ответила</strong>
          <code>
            {JSON.stringify({ domain: result.domain, ...result.answer })}
          </code>
          <small className="muted">ID запроса {result.requestId}</small>
        </div>
      )}
      {result?.ok === false && (
        <div role="status" className="stack">
          <strong>{requestErrorLabels[result.error] ?? result.error}</strong>
          {result.retryAt && (
            <span>
              Провайдер разрешает повторить запрос после{" "}
              {dateLabel(result.retryAt)}.
            </span>
          )}
        </div>
      )}
    </section>
  );
}

type RequestLog = {
  id: string;
  providerName: string;
  model: string;
  origin: "test" | "report" | "cache";
  domainCount: number;
  proxyPort: number | null;
  usingKey: boolean;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};

const requestOrigins = {
  test: "Проверка",
  report: "Отчёт",
  cache: "Повторная обработка",
};

function MediaRequestLogs({
  providers,
  revision,
}: {
  providers: Provider[];
  revision: number;
}) {
  const [provider, setProvider] = useState("");
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<
    Page<RequestLog> & { retentionDays: number }
  >();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<Page<RequestLog> & { retentionDays: number }>(
      base +
        "/requests?" +
        new URLSearchParams({ provider, offset: String(offset) }),
      { signal: controller.signal },
    )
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
  }, [provider, offset, revision, reload]);
  return (
    <section className="stack">
      <div className="actions">
        <label>
          Провайдер
          <select
            value={provider}
            onChange={(event) => {
              setProvider(event.target.value);
              setOffset(0);
            }}
          >
            <option value="">Все провайдеры</option>
            {providers.map((value) => (
              <option key={value.id} value={value.id}>
                {value.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="outline"
          onClick={() => {
            setOffset(0);
            setReload(reload + 1);
          }}
        >
          Обновить журнал
        </button>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {data && (
        <small className="muted">
          Срок хранения записей · {data.retentionDays} дней
        </small>
      )}
      {!data && !error && <p role="status">Загружаем журнал…</p>}
      {data?.items.length === 0 && <p>Запросов пока нет.</p>}
      <ul className="record-list">
        {data?.items.map((row) => {
          const startedAt = Date.parse(row.startedAt);
          const status = row.error
            ? (requestErrorLabels[row.error] ?? row.error)
            : row.finishedAt
              ? "Ответ получен"
              : Date.now() - startedAt > 120_000
                ? "Завершение не подтверждено"
                : "Выполняется";
          const seconds = row.finishedAt
            ? ((Date.parse(row.finishedAt) - startedAt) / 1000).toLocaleString(
                "ru",
                { maximumFractionDigits: 1 },
              )
            : null;
          return (
            <li className="stack compact" key={row.id}>
              <strong>
                {row.providerName} · {requestOrigins[row.origin]} · {status}
              </strong>
              <span>
                {dateLabel(row.startedAt)} · {row.model} · Доменов:{" "}
                {row.domainCount}
                {seconds && ` · ${seconds} с`}
              </span>
              <small className="muted">
                {row.proxyPort
                  ? `Порт прокси ${row.proxyPort}`
                  : "Прямое соединение"}{" "}
                · {row.usingKey ? "С API-ключом" : "Без API-ключа"} · ID{" "}
                {row.id}
              </small>
            </li>
          );
        })}
      </ul>
      {data && (
        <Pagination
          offset={offset}
          nextOffset={data.nextOffset}
          onChange={setOffset}
        />
      )}
    </section>
  );
}

function CacheRow({ row, onSaved }: { row: Domain; onSaved(): void }) {
  const action = useAction();
  return (
    <li>
      <form
        className="stack compact"
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          void action.run(async () => {
            await write(
              base + "/cache/" + encodeURIComponent(row.domain),
              "PUT",
              {
                country: fields.get("country") || null,
                kind: fields.get("kind"),
              },
            );
            onSaved();
          });
        }}
      >
        <strong>{row.domain}</strong>
        {row.rss?.url && (
          <small className="muted">
            RSS · {[row.rss.url, ...(row.rss.additionalUrls ?? [])].join(" · ")}
          </small>
        )}
        <div className="field-grid">
          <label>
            Страна
            <select name="country" defaultValue={row.country ?? ""}>
              <option value="">Не определена</option>
              <CountryChoices current={row.country ?? undefined} />
            </select>
          </label>
          <label>
            Тип источника
            <select name="kind" defaultValue={row.kind}>
              <option value="media">СМИ</option>
              <option value="other">Другой сайт</option>
              <option value="unknown">Неизвестно</option>
            </select>
          </label>
        </div>
        {row.dueAt && (
          <span>
            Повторная обработка в очереди
            {row.lastError && " · " + row.lastError}
          </span>
        )}
        <ErrorNotice>{action.error}</ErrorNotice>
        <div className="actions">
          <button type="submit" className="outline" disabled={action.busy}>
            Сохранить
          </button>
          <button
            type="button"
            className="outline"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await write(
                  base + "/cache/" + encodeURIComponent(row.domain) + "/retry",
                  "POST",
                );
                onSaved();
              })
            }
          >
            Обработать домен заново
          </button>
        </div>
      </form>
    </li>
  );
}

type DomainSaveResult = { added: number; updated: number; skipped: number };
class DomainInputError extends Error {}

function DomainForms({ onSaved }: { onSaved(): void }) {
  const action = useAction();
  const [result, setResult] = useState<DomainSaveResult>();
  const [importSource, setImportSource] = useState("file");

  function submit(event: FormEvent<HTMLFormElement>, bulk: boolean) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const rssUrls = String(fields.get("rssUrls") ?? "")
      .split(/\r?\n/)
      .map((url) => url.trim())
      .filter(Boolean);
    setResult(undefined);
    void action.run(
      async () => {
        const response = await fetch(
          "/api/v1/" + base + (bulk ? "/cache/import" : "/cache"),
          {
            method: "POST",
            credentials: "same-origin",
            headers: bulk ? undefined : { "Content-Type": "application/json" },
            body: bulk
              ? fields
              : JSON.stringify({
                  domain: fields.get("domain"),
                  country: fields.get("country"),
                  replace: fields.has("replace"),
                  rssUrls: rssUrls.length ? rssUrls : undefined,
                }),
          },
        );
        if (!response.ok) {
          if (response.status === 413)
            throw new DomainInputError("JSON должен занимать до 2 МБ.");
          if (response.status === 400) {
            const details = await response.json().catch(() => undefined);
            if (typeof details?.message === "string")
              throw new DomainInputError(details.message);
          }
          throw new ApiError(response.status);
        }
        const saved: DomainSaveResult = await response.json();
        setResult(saved);
        if (saved.added || saved.updated) {
          form.reset();
          onSaved();
        }
      },
      (failure) =>
        failure instanceof DomainInputError
          ? failure.message
          : messageFor(failure),
    );
  }

  return (
    <>
      <details className="stack">
        <summary>Добавить домен вручную</summary>
        <form className="stack" onSubmit={(event) => submit(event, false)}>
          <div className="field-grid">
            <label>
              Домен
              <input
                name="domain"
                placeholder="news.example.com"
                maxLength={253}
                required
              />
            </label>
            <label>
              Страна СМИ
              <select name="country" defaultValue="" required>
                <option value="" disabled>
                  Выберите страну
                </option>
                <CountryChoices />
              </select>
            </label>
            <label>
              RSS-ленты, по одному адресу в строке
              <textarea
                name="rssUrls"
                rows={3}
                placeholder="https://news.example.com/rss"
                maxLength={41000}
              />
            </label>
          </div>
          <div className="check-list">
            <label>
              <input type="checkbox" name="replace" /> Заменить настройки
              существующего домена
            </label>
          </div>
          <button type="submit" disabled={action.busy}>
            Сохранить домен
          </button>
        </form>
      </details>
      <details className="stack">
        <summary>Импортировать домены из JSON</summary>
        <form className="stack" onSubmit={(event) => submit(event, true)}>
          <p className="muted">
            До 1 000 доменов и 2 МБ. Укажите код страны из двух букв. Поле
            rssUrls необязательно и принимает до 10 адресов на домен.
          </p>
          <pre className="domain-import-example">
            {JSON.stringify(
              [
                {
                  domain: "news.example.com",
                  country: "BR",
                  rssUrls: [
                    "https://news.example.com/rss",
                    "https://news.example.com/politics/rss",
                  ],
                },
                { domain: "press.example.com", country: "BO" },
              ],
              null,
              2,
            )}
          </pre>
          <div className="field-grid">
            <label>
              Источник JSON
              <select
                value={importSource}
                onChange={(event) => setImportSource(event.target.value)}
              >
                <option value="file">Загрузить файл</option>
                <option value="text">Вставить текст</option>
              </select>
            </label>
            <label>
              Если домен уже в базе
              <select name="mode" defaultValue="keep">
                <option value="keep">Оставить запись как есть</option>
                <option value="replace">Обновить запись из JSON</option>
              </select>
            </label>
          </div>
          {importSource === "text" ? (
            <label>
              Текст JSON
              <textarea name="json" rows={8} spellCheck={false} required />
            </label>
          ) : (
            <label>
              Файл JSON
              <input
                type="file"
                name="file"
                accept=".json,application/json"
                required
              />
            </label>
          )}
          <small className="muted">
            При обновлении без поля rssUrls текущие ленты сохраняются. Пустой
            массив включает автоматический поиск.
          </small>
          <button type="submit" disabled={action.busy}>
            Импортировать домены
          </button>
        </form>
      </details>
      <ErrorNotice>{action.error}</ErrorNotice>
      {result && (
        <p role="status">
          Добавлено {result.added} · Обновлено {result.updated} · Пропущено{" "}
          {result.skipped}
        </p>
      )}
    </>
  );
}

function MediaCache() {
  const [rows, setRows] = useState<Page<Domain>>();
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);
  const [term, setTerm] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api<Page<Domain>>(
        base +
          "/cache?" +
          new URLSearchParams({ q: term, offset: String(offset) }),
        {
          signal: controller.signal,
        },
      )
        .then((result) => {
          if (!controller.signal.aborted) {
            setRows(result);
            setError("");
          }
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setError(messageFor(failure));
        });
    }, 250);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [term, offset, revision]);
  return (
    <section className="stack">
      <DomainForms
        onSaved={() => {
          setOffset(0);
          setTerm("");
          setRevision((value) => value + 1);
        }}
      />
      <label>
        Поиск в кэше доменов
        <input
          type="search"
          value={term}
          maxLength={253}
          onChange={(event) => {
            setOffset(0);
            setTerm(event.target.value);
          }}
        />
      </label>
      <div className="actions">
        <button
          type="button"
          className="outline"
          onClick={() => setRevision((value) => value + 1)}
        >
          Обновить кэш
        </button>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {rows?.items.length === 0 && <p>Домены не найдены.</p>}
      <ul className="record-list">
        {rows?.items.map((row) => (
          <CacheRow
            key={row.domain + row.updatedAt}
            row={row}
            onSaved={() => setRevision((value) => value + 1)}
          />
        ))}
      </ul>
      {rows && (
        <Pagination
          offset={offset}
          nextOffset={rows.nextOffset}
          onChange={setOffset}
        />
      )}
    </section>
  );
}

export function MediaRegionalitySettings() {
  const [open, setOpen] = useState(false);
  const [cache, setCache] = useState(false);
  const [logs, setLogs] = useState(false);
  const [data, setData] = useState<Configuration>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const refresh = () => setRevision((value) => value + 1);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<Configuration>(base, { signal: controller.signal })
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
  const settings = data?.settings;
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setSaved(false);
    void action.run(async () => {
      await write(base, "PUT", {
        enabled: fields.has("enabled"),
        automatic: fields.has("automatic"),
        batchSize: Number(fields.get("batchSize")),
        strategy: fields.get("strategy"),
        proxyHost: fields.get("proxyHost"),
        proxyUser: fields.get("proxyUser"),
        proxyFirst: Number(fields.get("proxyFirst")),
        proxyLast: Number(fields.get("proxyLast")),
        proxyPassword: fields.get("proxyPassword"),
      });
      const password = form.elements.namedItem("proxyPassword");
      if (password instanceof HTMLInputElement) password.value = "";
      setSaved(true);
      refresh();
    });
  }
  return (
    <details
      className="panel stack"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Региональность СМИ</summary>
      {open && (
        <>
          <ErrorNotice>{error || action.error}</ErrorNotice>
          {!settings && !error && <p role="status">Загружаем настройки…</p>}
          {settings && (
            <>
              <form className="stack" onSubmit={save}>
                <div className="check-list">
                  <label>
                    <input
                      name="enabled"
                      type="checkbox"
                      defaultChecked={settings.enabled}
                    />{" "}
                    Обрабатывать региональность СМИ
                  </label>
                  <label>
                    <input
                      name="automatic"
                      type="checkbox"
                      defaultChecked={settings.automatic}
                    />{" "}
                    Включать в новых отчётах по умолчанию
                  </label>
                </div>
                <div className="field-grid">
                  <label>
                    Ссылок для отправки, максимум 20
                    <input
                      name="batchSize"
                      type="number"
                      min={1}
                      max={20}
                      required
                      defaultValue={settings.batchSize}
                    />
                  </label>
                  <label>
                    Выбор провайдеров
                    <select name="strategy" defaultValue={settings.strategy}>
                      <option value="available">
                        Первый доступный по приоритету
                      </option>
                      <option value="parallel">
                        Параллельная работа провайдеров
                      </option>
                    </select>
                  </label>
                </div>
                <fieldset className="stack">
                  <legend>Proxy Master</legend>
                  <div className="field-grid">
                    <label>
                      Хост прокси
                      <input
                        name="proxyHost"
                        defaultValue={settings.proxyHost}
                      />
                    </label>
                    <label>
                      Логин прокси
                      <input
                        name="proxyUser"
                        defaultValue={settings.proxyUser}
                      />
                    </label>
                    <label>
                      Пароль прокси
                      <input
                        name="proxyPassword"
                        type="password"
                        autoComplete="new-password"
                        placeholder={
                          settings.hasProxyPassword
                            ? "Использовать сохранённый пароль"
                            : undefined
                        }
                      />
                    </label>
                    <label>
                      Первый порт
                      <input
                        name="proxyFirst"
                        type="number"
                        min={1}
                        max={65535}
                        required
                        defaultValue={settings.proxyFirst}
                      />
                    </label>
                    <label>
                      Последний порт
                      <input
                        name="proxyLast"
                        type="number"
                        min={1}
                        max={65535}
                        required
                        defaultValue={settings.proxyLast}
                      />
                    </label>
                  </div>
                </fieldset>
                <div className="actions">
                  <button type="submit" disabled={action.busy}>
                    Сохранить настройки региональности
                  </button>
                </div>
                {saved && <p role="status">Настройки сохранены.</p>}
              </form>
              {data?.providers.map((provider) => (
                <ProviderForm
                  key={provider.id}
                  provider={provider}
                  testDomain={data?.testDomain}
                  onSaved={refresh}
                />
              ))}
              <ProviderForm
                key={"new-" + data?.providers.length}
                onSaved={refresh}
              />
              <details
                className="panel stack"
                onToggle={(event) => setLogs(event.currentTarget.open)}
              >
                <summary>Журнал запросов чат-провайдеров</summary>
                {logs && (
                  <MediaRequestLogs
                    providers={data?.providers ?? []}
                    revision={revision}
                  />
                )}
              </details>
              <details
                className="panel stack"
                onToggle={(event) => setCache(event.currentTarget.open)}
              >
                <summary>Кэш региональности доменов</summary>
                {cache && <MediaCache />}
              </details>
            </>
          )}
        </>
      )}
    </details>
  );
}
