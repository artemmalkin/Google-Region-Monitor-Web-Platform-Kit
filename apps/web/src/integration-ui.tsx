import { Pagination, type Page } from "./pagination";
import { ProviderPanel } from "./provider-ui";
import { MediaRegionalitySettings } from "./media-regionality-ui";
import { RssPanel } from "./rss-ui";
import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { ErrorNotice, useAction } from "./security-ui";

const scopeLabels = {
  "companion.connect": "Фоновая связь расширения и раскрытие GOTO",
  "daily_links.view": "Проверка ссылок из ежедневных отчётов",
  "api.reports.read": "Читать профили и отчёты",
  "api.reports.generate": "Запускать генерацию",
  "api.tasks.read": "Проверять статус заданий",
};

type Token = {
  id: string;
  name: string;
  scopes: (keyof typeof scopeLabels)[];
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

type Totals = {
  currency: string;
  actual: string | null;
  estimated: string | null;
  unknownCount: number;
  system?: Omit<Totals, "currency" | "system">;
};

type Entry = {
  requestId: string;
  method: string;
  pathTemplate: string;
  statusCode: number;
  createdAt: string;
};

function Costs({
  totals,
  currency,
}: {
  totals: Omit<Totals, "currency">;
  currency: string;
}) {
  return (
    <dl>
      <dt>Подтверждённая сумма</dt>
      <dd>{totals.actual === null ? "—" : totals.actual + " " + currency}</dd>
      <dt>Расчётная сумма</dt>
      <dd>
        {totals.estimated === null ? "—" : totals.estimated + " " + currency}
      </dd>
      <dt>Операции с неизвестной стоимостью</dt>
      <dd>{totals.unknownCount}</dd>
    </dl>
  );
}

export function Integration({ permissions }: { permissions: string[] }) {
  const [tokens, setTokens] = useState<Page<Token>>();
  const [tokenOffset, setTokenOffset] = useState(0);
  const [ownOffset, setOwnOffset] = useState(0);
  const [globalOffset, setGlobalOffset] = useState(0);
  const [secret, setSecret] = useState("");
  const [totals, setTotals] = useState<Totals>();
  const [all, setAll] = useState<Totals>();
  const [requests, setRequests] = useState<Page<Entry>>();
  const [allRequests, setAllRequests] = useState<Page<Entry>>();
  const [loadError, setLoadError] = useState("");
  const action = useAction();
  const canManage = permissions.includes("api.tokens.manage_self");
  const canReadCosts = permissions.includes("admin.costs.view");
  const canReadLogs = permissions.includes("admin.logs.view");
  const available = Object.entries(scopeLabels).filter(([key]) =>
    permissions.includes(key),
  );

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const failed = (error: unknown) => {
      if (!controller.signal.aborted) setLoadError(messageFor(error));
    };
    void api<Page<Token>>("account/api-tokens?offset=" + tokenOffset, options)
      .then(setTokens)
      .catch(failed);
    void api<{ costs: Totals; requests: Entry[]; nextOffset: number | null }>(
      "account/usage?offset=" + ownOffset,
      options,
    )
      .then((usage) => {
        setTotals(usage.costs);
        setRequests({ items: usage.requests, nextOffset: usage.nextOffset });
      })
      .catch(failed);
    if (canReadCosts)
      void api<Totals>("admin/costs", options).then(setAll).catch(failed);
    if (canReadLogs)
      void api<Page<Entry>>(
        "admin/api-requests?offset=" + globalOffset,
        options,
      )
        .then(setAllRequests)
        .catch(failed);
    return () => controller.abort();
  }, [canReadCosts, canReadLogs, tokenOffset, ownOffset, globalOffset]);

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setSecret("");
    void action.run(async () => {
      const { token } = await write<Token & { token: string }>(
        "account/api-tokens",
        "POST",
        {
          name: values.get("name"),
          scopes: values.getAll("scopes"),
          expiresInDays: Number(values.get("days")),
        },
      );
      setSecret(token);
      setTokenOffset(0);
      setTokens(await api("account/api-tokens?offset=0"));
      form.reset();
    });
  }

  return (
    <main className="catalog">
      <h1>API и расходы</h1>
      <ProviderPanel
        canRead={canReadCosts}
        canEdit={permissions.includes("admin.settings.manage")}
      />
      {permissions.includes("admin.settings.manage") && (
        <>
          <MediaRegionalitySettings />
          <RssPanel />
        </>
      )}
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      <section className="panel stack">
        <h2>Токены API</h2>
        {canManage && available.length > 0 && (
          <form className="stack" onSubmit={create}>
            <label>
              Название токена
              <input name="name" maxLength={80} required />
            </label>
            <label>
              Срок действия, дней
              <input
                name="days"
                type="number"
                min={1}
                max={365}
                defaultValue={30}
                required
              />
            </label>
            <fieldset>
              <legend>Разрешения токена</legend>
              <div className="check-list">
                {available.map(([key, title]) => (
                  <label key={key}>
                    <input type="checkbox" name="scopes" value={key} />
                    {title}
                  </label>
                ))}
              </div>
            </fieldset>
            <button disabled={action.busy}>Создать токен</button>
          </form>
        )}
        {secret && (
          <div className="stack">
            <label>
              Скопируйте токен. Он показан один раз.
              <input
                aria-label="Новый токен"
                readOnly
                value={secret}
                onFocus={(event) => event.target.select()}
                autoComplete="off"
              />
            </label>
            <button className="outline" onClick={() => setSecret("")}>
              Скрыть токен
            </button>
          </div>
        )}
        {tokens?.items.length === 0 && <p>Токенов пока нет.</p>}
        <ul className="record-list">
          {tokens?.items.map((token) => (
            <li key={token.id}>
              <div className="stack compact">
                <strong>{token.name}</strong>
                <span>
                  {token.scopes.map((key) => scopeLabels[key]).join(", ")}
                </span>
                <span>
                  Действует до{" "}
                  {new Date(token.expiresAt).toLocaleDateString("ru-RU")}
                </span>
              </div>
              {token.revokedAt ? (
                <span>Отозван</span>
              ) : (
                <button
                  className="outline"
                  disabled={action.busy}
                  onClick={() => {
                    setSecret("");
                    void action.run(async () => {
                      await api("account/api-tokens/" + token.id, {
                        method: "DELETE",
                      });
                      setTokens(
                        (current) =>
                          current && {
                            ...current,
                            items: current.items.map((item) =>
                              item.id === token.id
                                ? {
                                    ...item,
                                    revokedAt: new Date().toISOString(),
                                  }
                                : item,
                            ),
                          },
                      );
                    });
                  }}
                >
                  Отозвать
                </button>
              )}
            </li>
          ))}
        </ul>
        <Pagination
          offset={tokenOffset}
          nextOffset={tokens?.nextOffset ?? null}
          onChange={setTokenOffset}
        />
      </section>
      {totals && (
        <section className="panel stack">
          <h2>Мои расходы</h2>
          <p>
            Суммы относятся к инициатору задания. Пользователи, присоединившиеся
            к нему, не получают повторного начисления.
          </p>
          <Costs totals={totals} currency={totals.currency} />
        </section>
      )}
      {all && (
        <section className="panel stack">
          <h2>Все расходы</h2>
          <Costs totals={all} currency={all.currency} />
          {all.system && (
            <>
              <h3>Системные задания</h3>
              <Costs totals={all.system} currency={all.currency} />
            </>
          )}
        </section>
      )}
      {requests && (
        <RequestLog
          heading="Мои запросы API"
          entries={requests}
          offset={ownOffset}
          onChange={setOwnOffset}
        />
      )}
      {allRequests && (
        <RequestLog
          heading="Журнал внешнего API"
          entries={allRequests}
          offset={globalOffset}
          onChange={setGlobalOffset}
        />
      )}
    </main>
  );
}

function RequestLog({
  heading,
  entries,
  offset,
  onChange,
}: {
  heading: string;
  entries: Page<Entry>;
  offset: number;
  onChange(offset: number): void;
}) {
  return (
    <section className="panel stack">
      <h2>{heading}</h2>
      {!entries.items.length && <p>Запросов пока нет.</p>}
      <ul className="record-list">
        {entries.items.map((entry) => (
          <li key={entry.requestId}>
            <span>
              {entry.method} {entry.pathTemplate} · HTTP {entry.statusCode}
            </span>
            <time dateTime={entry.createdAt}>
              {new Date(entry.createdAt).toLocaleString("ru-RU")}
            </time>
          </li>
        ))}
      </ul>
      <Pagination
        offset={offset}
        nextOffset={entries.nextOffset}
        onChange={onChange}
      />
    </section>
  );
}
