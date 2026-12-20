import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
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
  nextAt: string;
};
type Configuration = { settings: Settings; providers: Provider[] };
type Domain = {
  domain: string;
  kind: string;
  country: string | null;
  dueAt: string | null;
  updatedAt: string;
  lastError: string | null;
};

function ProviderForm({
  provider,
  onSaved,
}: {
  provider?: Provider;
  onSaved(): void;
}) {
  const [kind, setKind] = useState(provider?.kind ?? "chatinfinity");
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
          apiKey: String(fields.get("apiKey") ?? ""),
        },
      );
      const key = form.elements.namedItem("apiKey");
      if (key instanceof HTMLInputElement) key.value = "";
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
              onChange={(event) => setKind(event.target.value)}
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
            API-ключ
            <input
              name="apiKey"
              type="password"
              autoComplete="new-password"
              required={!provider}
              placeholder={
                provider ? "Использовать сохранённый ключ" : undefined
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
            Последняя ошибка · {provider.lastError}. Следующая попытка после{" "}
            {dateLabel(provider.nextAt)}.
          </p>
        )}
        <ErrorNotice>{action.error}</ErrorNotice>
        <div className="actions">
          <button type="submit" disabled={action.busy}>
            Сохранить провайдера
          </button>
        </div>
      </form>
    </details>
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
                  onSaved={refresh}
                />
              ))}
              <ProviderForm
                key={"new-" + data?.providers.length}
                onSaved={refresh}
              />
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
