import {
  defaultImportantKeywordColor,
  importantKeywordStyle,
} from "../../../packages/core/src/text-marks";
import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { ErrorNotice, useAction } from "./security-ui";

type Policy = {
  reportDays: number | null;
  visitDays: number;
  highlightKeywords: boolean;
  relevanceEnabled: boolean;
  relevance?: { examples: number; lastRankedAt: string | null };
  importantKeywordColor: string;
};

export function ReportPolicy() {
  const [policy, setPolicy] = useState<Policy>();
  const [auto, setAuto] = useState(false);
  const [color, setColor] = useState(defaultImportantKeywordColor);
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
          setColor(value.importantKeywordColor ?? defaultImportantKeywordColor);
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
        highlightKeywords: fields.has("highlightKeywords"),
        relevanceEnabled: fields.has("relevanceEnabled"),
        importantKeywordColor: color,
      });
      setPolicy(value);
      setSaved(true);
    });
  }
  return (
    <section className="panel stack">
      <h2>Настройки отчётов</h2>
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
            <label>
              <input
                type="checkbox"
                name="highlightKeywords"
                defaultChecked={policy.highlightKeywords}
              />{" "}
              Выделять важные ключевые слова в заголовках и аннотациях
            </label>
            <label>
              <input
                type="checkbox"
                name="relevanceEnabled"
                defaultChecked={policy.relevanceEnabled}
              />{" "}
              Сортировать статьи по истории ежедневных отчётов DOCX
            </label>
          </div>
          <small>
            Сайт сопоставляет ссылки из DOCX с сохранёнными статьями. Заголовок
            сильнее влияет на порядок, чем аннотация. Обработка идёт в фоне, и
            новые результаты появляются постепенно.
            {policy.relevanceEnabled && policy.relevance && (
              <>
                {" "}
                Найдено примеров:{" "}
                {policy.relevance.examples.toLocaleString("ru-RU")}.
                {policy.relevance.lastRankedAt &&
                  " Последний пересчёт: " +
                    new Date(policy.relevance.lastRankedAt).toLocaleString(
                      "ru-RU",
                    ) +
                    "."}
              </>
            )}
          </small>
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
            <label>
              Цвет выделения важных слов
              <input
                type="color"
                value={color}
                onChange={(event) => {
                  setColor(event.target.value);
                  setSaved(false);
                }}
              />
              <span>
                <mark style={importantKeywordStyle(color)}>
                  Важное совпадение
                </mark>
              </span>
            </label>
          </div>
          <button type="submit" disabled={action.busy}>
            Сохранить настройки отчётов
          </button>
          {saved && <p role="status">Настройки отчётов сохранены.</p>}
        </form>
      )}
    </section>
  );
}
