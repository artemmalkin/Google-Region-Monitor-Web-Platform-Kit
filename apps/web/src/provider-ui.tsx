import { useEffect, useState, type FormEvent } from "react";
import type { BudgetRate } from "../../../packages/core/src/collection/workload";
import { api, messageFor, write } from "./api";
import { BudgetCalculator } from "./budget-ui";
import { ErrorNotice, dateLabel, useAction } from "./security-ui";

type Settings = { concurrentRequests: number; intervalMs: number };
type Stats = {
  updatedAt?: string;
  unconfigured?: boolean;
  failed?: boolean;
  balance?: number | null;
  budgetRates?: BudgetRate[];
  types?: {
    type: string;
    available: boolean;
    average: number | null;
    estimatedRemaining: number | null;
    completed: number;
  }[];
  lastReport?: {
    at: string;
    count: number;
    confirmed: number;
    amount: number | null;
  } | null;
};
type Status = { snapshot: Stats | null; refreshing: boolean };

function dollars(amount: number | null | undefined) {
  return amount == null
    ? "—"
    : amount.toLocaleString("ru-RU", { maximumFractionDigits: 8 }) + " USD";
}

export function ProviderPanel({
  canRead,
  canEdit,
}: {
  canRead: boolean;
  canEdit: boolean;
}) {
  const [settings, setSettings] = useState<Settings>();
  const [stat, setStat] = useState<Stats | null>();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let timer: ReturnType<typeof setTimeout>;
    function failure(value: unknown) {
      if (!controller.signal.aborted) setError(messageFor(value));
    }
    function refresh() {
      if (!canRead) return;
      void api<Status>("admin/provider/stats", options)
        .then((value) => {
          if (controller.signal.aborted) return;
          setStat(value.snapshot);
          setRefreshing(value.refreshing);
          timer = setTimeout(refresh, value.refreshing ? 1300 : 4000);
        })
        .catch(failure);
    }
    refresh();
    if (canEdit)
      void api<Settings>("admin/provider/settings", options)
        .then(setSettings)
        .catch(failure);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [canRead, canEdit]);

  function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setSaved(false);
    void action.run(async () => {
      setSettings(
        await write<Settings>("admin/provider/settings", "PUT", {
          concurrentRequests: Number(fields.get("concurrentRequests")),
          intervalMs: Number(fields.get("intervalMs")),
        }),
      );
      setSaved(true);
    });
  }

  return (
    <>
      <BudgetCalculator history={stat} canReadHistory={canRead} />
      {canRead && (
        <section className="panel stack" id="provider-stats">
          <h2>Баланс и статистика 2Captcha</h2>
          <ErrorNotice>{error || action.error}</ErrorNotice>
          <div className="actions">
            <button
              disabled={action.busy || refreshing}
              onClick={() =>
                void action.run(async () => {
                  await write("admin/provider/stats/refresh", "POST");
                  setRefreshing(true);
                })
              }
            >
              Обновить из 2Captcha
            </button>
            {refreshing && (
              <span role="status">Запрашиваем данные у 2Captcha…</span>
            )}
          </div>
          {stat?.unconfigured && (
            <p>
              Укажите ключ 2Captcha в серверном файле .env и перезапустите
              Worker.
            </p>
          )}
          {stat?.failed && <p>Не удалось обновить статистику 2Captcha.</p>}
          {stat === null && !refreshing && (
            <p>
              Нажмите «Обновить из 2Captcha», чтобы загрузить баланс и историю.
            </p>
          )}
          {stat?.updatedAt && (
            <>
              <dl className="field-grid">
                <div>
                  <dt>Баланс аккаунта</dt>
                  <dd>
                    {stat.balance == null
                      ? "Недоступен"
                      : dollars(stat.balance)}
                  </dd>
                </div>
                <div>
                  <dt>Последний отчёт</dt>
                  <dd>
                    {stat.lastReport
                      ? stat.lastReport.amount === null
                        ? "Подтверждено " +
                          stat.lastReport.confirmed +
                          " из " +
                          stat.lastReport.count
                        : dollars(stat.lastReport.amount) +
                          " · " +
                          stat.lastReport.count +
                          " задач"
                      : "—"}
                  </dd>
                </div>
                <div>
                  <dt>Обновлено</dt>
                  <dd>{dateLabel(stat.updatedAt)}</dd>
                </div>
              </dl>
              <div className="field-grid">
                {stat.types?.map((row) => (
                  <section key={row.type}>
                    <h3>
                      {row.type === "scrape"
                        ? "2Captcha Scrape"
                        : "Google Search API"}
                    </h3>
                    {row.available ? (
                      <dl>
                        <dt>Средняя стоимость задачи</dt>
                        <dd>{dollars(row.average)}</dd>
                        <dt>Успешные задачи в последних 100 записях</dt>
                        <dd>{row.completed}</dd>
                        <dt>Примерно осталось запросов</dt>
                        <dd>
                          {row.estimatedRemaining?.toLocaleString("ru-RU") ??
                            "—"}
                        </dd>
                      </dl>
                    ) : (
                      <p>История этого источника недоступна.</p>
                    )}
                  </section>
                ))}
              </div>
            </>
          )}
        </section>
      )}
      {canEdit && (
        <section className="panel stack">
          <h2>Ограничения API 2Captcha</h2>
          {!canRead && <ErrorNotice>{error || action.error}</ErrorNotice>}
          {settings && (
            <form className="stack" onSubmit={update}>
              <div className="field-grid">
                <label>
                  Одновременные API-запросы
                  <input
                    name="concurrentRequests"
                    type="number"
                    min={1}
                    max={10}
                    defaultValue={settings.concurrentRequests}
                    required
                  />
                </label>
                <label>
                  Интервал между стартами, мс
                  <input
                    name="intervalMs"
                    type="number"
                    min={0}
                    max={10000}
                    defaultValue={settings.intervalMs}
                    required
                  />
                </label>
              </div>
              <button disabled={action.busy}>Сохранить ограничения</button>
              {saved && <p role="status">Ограничения сохранены.</p>}
            </form>
          )}
        </section>
      )}
    </>
  );
}
