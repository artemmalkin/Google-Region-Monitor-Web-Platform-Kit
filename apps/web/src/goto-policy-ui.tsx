import { useEffect, useState, type FormEvent } from "react";
import type { GotoPolicy } from "../../../packages/core/src/goto-policy";
import { api, messageFor, write } from "./api";
import { ErrorNotice, useAction } from "./security-ui";

const modes = {
  WATCHED: "По открытым отчётам",
  CONTINUOUS: "Постоянно",
  PAUSED: "Пауза",
} as const;
const descriptions = {
  WATCHED:
    "Задания выдаются для отчётов, которые открыты сейчас или были просмотрены недавно.",
  CONTINUOUS:
    "Задания выдаются и при закрытых отчётах. В очередь попадают новые и уже сохранённые отчёты.",
  PAUSED:
    "Расширения заканчивают выданные задания. Очередь ждёт возобновления обработки.",
} as const;

export function GotoSettings() {
  const [policy, setPolicy] = useState<GotoPolicy>();
  const [mode, setMode] = useState<GotoPolicy["mode"]>("WATCHED");
  const [loadError, setLoadError] = useState("");
  const [flowError, setFlowError] = useState("");
  const [saved, setSaved] = useState(false);
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    void api<GotoPolicy>("admin/goto-policy", { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        setPolicy(value);
        setMode(value.mode);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy) return;
    const fields = new FormData(event.currentTarget);
    const days = fields.get("backgroundDays");
    const flow = {
      batchSize: Number(fields.get("batchSize")),
      parallelism: Number(fields.get("parallelism")),
      accountLimit: Number(fields.get("accountLimit")),
      batchIntervalMs: Number(fields.get("batchIntervalMs")),
    };
    setSaved(false);
    setFlowError("");
    if (flow.parallelism > flow.batchSize) {
      setFlowError(
        "Число одновременных переходов не может быть больше размера пачки.",
      );
      return;
    }
    void action.run(async () => {
      const value = await write<GotoPolicy>("admin/goto-policy", "PUT", {
        mode,
        flow,
        watchSeconds: Number(fields.get("watchSeconds")),
        preferWatched:
          mode === "CONTINUOUS"
            ? fields.has("preferWatched")
            : policy.preferWatched,
        backgroundDays:
          days === null
            ? policy.backgroundDays
            : days === ""
              ? null
              : Number(days),
      });
      setPolicy(value);
      setSaved(true);
    });
  }

  return (
    <section className="panel stack" aria-labelledby="goto-settings-title">
      <h2 id="goto-settings-title">Обработка ссылок Google /goto</h2>
      <ErrorNotice>{loadError || flowError || action.error}</ErrorNotice>
      {!policy && !loadError && <p role="status">Загружаем настройки…</p>}
      {policy && (
        <form
          className="stack"
          onSubmit={save}
          onChange={() => {
            setSaved(false);
            setFlowError("");
          }}
        >
          <div className="field-grid">
            <label>
              Режим обработки /goto
              <select
                value={mode}
                onChange={(event) =>
                  setMode(event.target.value as GotoPolicy["mode"])
                }
              >
                {Object.entries(modes).map(([value, name]) => (
                  <option value={value} key={value}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Окно активности отчёта, секунд
              <input
                name="watchSeconds"
                type="number"
                min="15"
                max="3600"
                defaultValue={policy.watchSeconds}
                required
              />
              <small className="muted">
                Отсчитывается от последнего продления просмотра.
              </small>
            </label>
          </div>
          <p>
            {descriptions[mode]} Подключённые расширения получают задания в
            фоне, пока у пользователей работает браузер.
          </p>
          <fieldset className="stack" disabled={mode !== "CONTINUOUS"}>
            <legend>Постоянная обработка</legend>
            <label>
              Включать в фон отчёты за последние дни
              <input
                name="backgroundDays"
                type="number"
                min="1"
                max="3650"
                defaultValue={policy.backgroundDays ?? ""}
                placeholder="Все сохранённые отчёты"
              />
            </label>
            <div className="check-list">
              <label>
                <input
                  type="checkbox"
                  name="preferWatched"
                  defaultChecked={policy.preferWatched}
                />
                Сначала обрабатывать открытые отчёты
              </label>
            </div>
          </fieldset>
          <fieldset className="stack">
            <legend>Потоки расширений</legend>
            <div className="field-grid">
              <label>
                Ссылок в пачке на браузер
                <input
                  name="batchSize"
                  type="number"
                  min="1"
                  max="8"
                  required
                  defaultValue={policy.flow.batchSize}
                />
                <small className="muted">
                  Сколько ссылок браузер получает за одно обращение к сайту.
                </small>
              </label>
              <label>
                Одновременных переходов в браузере
                <input
                  name="parallelism"
                  type="number"
                  min="1"
                  max="4"
                  required
                  defaultValue={policy.flow.parallelism}
                />
                <small className="muted">
                  Сколько ссылок из пачки расширение раскрывает одновременно.
                </small>
              </label>
              <label>
                Выданных ссылок на аккаунт
                <input
                  name="accountLimit"
                  type="number"
                  min="1"
                  max="32"
                  required
                  defaultValue={policy.flow.accountLimit}
                />
                <small className="muted">
                  Общий предел для всех браузеров одного пользователя.
                </small>
              </label>
              <label>
                Интервал между запросами пачек, мс
                <input
                  name="batchIntervalMs"
                  type="number"
                  min="1500"
                  max="15000"
                  required
                  defaultValue={policy.flow.batchIntervalMs}
                />
                <small className="muted">
                  Минимальное время от начала одного запроса до следующего.
                </small>
              </label>
            </div>
            <p className="muted">
              Пачки доступны с версии 0.5.4. Старые расширения получают по одной
              ссылке.
            </p>
          </fieldset>
          <button type="submit" disabled={action.busy}>
            Сохранить настройки /goto
          </button>
          {saved && <p role="status">Настройки /goto сохранены.</p>}
        </form>
      )}
    </section>
  );
}
