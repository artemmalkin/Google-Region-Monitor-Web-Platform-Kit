import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { ErrorNotice, useAction } from "./security-ui";

type Policy = { reportDays: number | null; visitDays: number };

export function ReportPolicy() {
  const [policy, setPolicy] = useState<Policy>();
  const [auto, setAuto] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saved, setSaved] = useState(false);
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    void api<Policy>("admin/report-policy", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setPolicy(value);
          setAuto(value.reportDays !== null);
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const reportDays = auto ? Number(fields.get("reportDays")) : null;
    if (
      reportDays !== null &&
      (policy?.reportDays == null || reportDays < policy.reportDays) &&
      !window.confirm(
        "Отчёты старше выбранного срока, включая последние версии, будут удалены при следующей очистке. Сохранить?",
      )
    )
      return;
    setSaved(false);
    void action.run(async () => {
      const value = await write<Policy>("admin/report-policy", "PUT", {
        reportDays,
        visitDays: Number(fields.get("visitDays")),
      });
      setPolicy(value);
      setSaved(true);
    });
  }
  return (
    <section className="panel stack">
      <h2>Хранение отчётов и прочитанных ссылок</h2>
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      {policy && (
        <form className="stack" onSubmit={save}>
          <div className="check-list">
            <label>
              <input
                type="checkbox"
                checked={auto}
                onChange={(event) => setAuto(event.target.checked)}
              />{" "}
              Автоматически удалять старые отчёты
            </label>
          </div>
          <div className="field-grid">
            <label>
              Хранить отчёты, дней
              <input
                name="reportDays"
                type="number"
                min={1}
                max={3650}
                defaultValue={policy.reportDays ?? 90}
                disabled={!auto}
                required
              />
            </label>
            <label>
              Хранить отметки о переходах, дней
              <input
                name="visitDays"
                type="number"
                min={1}
                max={3650}
                defaultValue={policy.visitDays}
                required
              />
            </label>
          </div>
          <button type="submit" disabled={action.busy}>
            Сохранить сроки хранения
          </button>
          {saved && <p role="status">Сроки хранения сохранены.</p>}
        </form>
      )}
    </section>
  );
}
