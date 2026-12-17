import { useEffect, useState } from "react";
import { api, messageFor } from "./api";
import { Pagination, type Page } from "./pagination";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

type Upload = {
  id: string;
  fileName: string;
  createdAt: string;
  source: "web" | "email";
  owner: { displayName: string } | null;
  _count: { links: number };
};

export function DailyUploads({
  admin,
  viaMail,
  revision,
  onChange,
}: {
  admin: boolean;
  viaMail: boolean;
  revision: number;
  onChange(count: number): void;
}) {
  const [scope, setScope] = useState("own");
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<Page<Upload>>();
  const [refresh, setRefresh] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    void api<Page<Upload>>(
      "daily-links/uploads?scope=" + scope + "&offset=" + offset,
      { signal: controller.signal },
    )
      .then((value) => {
        if (!value.items.length && offset) setOffset(0);
        else setRows(value);
        setError("");
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [scope, offset, revision, refresh]);

  function undo(upload: Upload) {
    if (
      !window.confirm(
        "Отменить загрузку «" +
          upload.fileName +
          "»? Ссылки из других файлов останутся в истории.",
      )
    )
      return;
    void action.run(async () => {
      const result = await api<{ removed: number; count: number }>(
        "daily-links/uploads/" + upload.id,
        { method: "DELETE" },
      );
      onChange(result.count);
      setMessage("Загрузка отменена. Удалено ссылок — " + result.removed + ".");
      setRefresh((value) => value + 1);
    });
  }

  return (
    <section className="panel stack">
      <h2>Загруженные файлы</h2>
      {viaMail && (
        <div className="actions">
          <button
            type="button"
            className="outline"
            onClick={() => setRefresh((value) => value + 1)}
          >
            Обновить список
          </button>
        </div>
      )}
      {admin && (
        <label>
          Чьи загрузки показать
          <select
            aria-label="Чьи загрузки показать"
            value={scope}
            onChange={(event) => {
              setScope(event.target.value);
              setOffset(0);
              setRows(undefined);
            }}
          >
            <option value="own">Мои файлы</option>
            <option value="all">Файлы всех пользователей</option>
          </select>
        </label>
      )}
      <ErrorNotice>{error || action.error}</ErrorNotice>
      {message && <p role="status">{message}</p>}
      {rows?.items.length === 0 && <p>Загрузок со ссылками пока нет.</p>}
      {rows && (
        <ul className="record-list daily-files">
          {rows.items.map((upload) => (
            <li key={upload.id}>
              <div className="stack compact">
                <strong>
                  <bdi>{upload.fileName}</bdi>
                </strong>
                <span>
                  {dateLabel(upload.createdAt)} · Ссылок — {upload._count.links}
                  {upload.source === "email" && " · По почте"}
                </span>
                {admin && scope === "all" && (
                  <span>
                    {upload.source === "email"
                      ? "Почтовый ящик"
                      : (upload.owner?.displayName ??
                        "Старая загрузка без автора")}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="outline"
                disabled={action.busy}
                onClick={() => undo(upload)}
              >
                Отменить загрузку
              </button>
            </li>
          ))}
        </ul>
      )}
      <Pagination
        offset={offset}
        nextOffset={rows?.nextOffset ?? null}
        onChange={setOffset}
      />
    </section>
  );
}
