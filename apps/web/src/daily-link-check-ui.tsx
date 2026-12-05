import { useState, type FormEvent } from "react";
import { write } from "./api";
import { ErrorNotice, useAction } from "./security-ui";

type CheckResult = {
  links: { url: string; lines: number[]; fileNames: string[] | null }[];
  invalid: { line: number; text: string }[];
};

export function DailyLinkSources({ names }: { names: string[] }) {
  return names.length ? (
    <div>
      <span>Файлы с этой ссылкой</span>
      <ul>
        {names.map((name) => (
          <li key={name}>
            <bdi>{name}</bdi>
          </li>
        ))}
      </ul>
    </div>
  ) : (
    <span className="muted">
      Имена файлов для этой ссылки ещё не сохранены.
    </span>
  );
}

export function DailyLinkCheck() {
  const action = useAction();
  const [result, setResult] = useState<CheckResult>();
  const [validation, setValidation] = useState("");
  const found =
    result?.links.filter(({ fileNames }) => fileNames !== null).length ?? 0;
  const duplicates =
    result?.links.filter(({ lines }) => lines.length > 1).length ?? 0;

  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("urls") ?? "");
    const lines = text.split(/\r\n|[\r\n]/).filter((line) => line.trim());
    setResult(undefined);
    if (!lines.length || lines.length > 200) {
      setValidation("Вставьте от 1 до 200 ссылок, по одной на строку.");
      return;
    }
    setValidation("");
    void action.run(async () => {
      setResult(
        await write<CheckResult>("daily-links/check", "POST", { text }),
      );
    });
  }

  return (
    <section className="panel stack">
      <h2>Проверить список ссылок</h2>
      <form className="stack" onSubmit={check}>
        <label>
          Ссылки для проверки
          <textarea
            name="urls"
            rows={5}
            maxLength={20000}
            required
            disabled={action.busy}
            placeholder={
              "https://example.org/article-one\nhttps://example.org/article-two"
            }
            aria-describedby="daily-link-limit"
          />
        </label>
        <p id="daily-link-limit" className="muted">
          До 200 ссылок и 20 000 символов. Вставьте по одной ссылке на строку.
        </p>
        <button disabled={action.busy}>
          {action.busy ? "Проверяем…" : "Проверить ссылки"}
        </button>
      </form>
      <ErrorNotice>{validation || action.error}</ErrorNotice>
      {result && (
        <section className="stack" aria-label="Результаты проверки">
          <p role="status">
            В истории — {found}. Не найдено — {result.links.length - found}.
          </p>
          {duplicates > 0 && (
            <p>Дублирующиеся ссылки во вставленном списке — {duplicates}.</p>
          )}
          {result.links.length > 0 && (
            <ul className="record-list daily-files">
              {result.links.map(({ url, lines, fileNames }) => (
                <li key={url}>
                  <div className="stack compact">
                    <strong>{url}</strong>
                    <span>
                      {fileNames ? "Есть в истории" : "Нет в истории"}
                    </span>
                    {lines.length > 1 && (
                      <span>
                        Дублирующаяся ссылка · строки {lines.join(", ")}
                      </span>
                    )}
                    {fileNames && <DailyLinkSources names={fileNames} />}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {result.invalid.length > 0 && (
            <details open className="daily-files">
              <summary>
                Строки, которые не удалось проверить — {result.invalid.length}
              </summary>
              <ul>
                {result.invalid.map(({ line, text }) => (
                  <li key={line}>
                    Строка {line} · {text}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
    </section>
  );
}
