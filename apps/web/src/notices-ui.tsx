import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { Pagination, type Page } from "./pagination";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

type Notice = {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
};
type Recipient = { id: string; displayName: string; email: string };

export function Notices({
  canSend,
  unread,
  onChange,
}: {
  canSend: boolean;
  unread: number;
  onChange(): void;
}) {
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [notices, setNotices] = useState<Page<Notice>>();
  const [error, setError] = useState("");
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    void api<Page<Notice>>("notices?offset=" + offset, {
      signal: controller.signal,
    })
      .then((data) => {
        setNotices(data);
        setError("");
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [offset, revision]);
  function refresh() {
    onChange();
    setRevision((value) => value + 1);
  }
  function mark(id?: string) {
    void action.run(async () => {
      await write("notices/read", "POST", id ? { id } : {});
      refresh();
    });
  }
  return (
    <main className="catalog stack">
      <h1>Уведомления</h1>
      <section className="panel stack">
        <div className="actions notice-list-heading">
          <h2>Входящие</h2>
          {unread > 0 && (
            <button
              className="outline"
              disabled={action.busy}
              onClick={() => mark()}
            >
              Отметить все прочитанными
            </button>
          )}
        </div>
        <ErrorNotice>{error || action.error}</ErrorNotice>
        {notices?.items.length === 0 && <p>Уведомлений пока нет.</p>}
        {notices?.items.map((notice) => (
          <article
            key={notice.id}
            className={
              "panel stack compact notice-message" +
              (notice.readAt ? "" : " notice-unread")
            }
          >
            <h3>{notice.title}</h3>
            <small>
              {dateLabel(notice.createdAt)}
              {notice.readAt ? "" : " · Новое"}
            </small>
            <p>{notice.body}</p>
            {!notice.readAt && (
              <button
                className="outline"
                disabled={action.busy}
                onClick={() => mark(notice.id)}
              >
                Отметить прочитанным
              </button>
            )}
          </article>
        ))}
        <Pagination
          offset={offset}
          nextOffset={notices?.nextOffset ?? null}
          onChange={setOffset}
        />
      </section>
      {canSend && <NoticeComposer onSent={refresh} />}
    </main>
  );
}

function NoticeComposer({ onSent }: { onSent(): void }) {
  const [audience, setAudience] = useState<"everyone" | "selected">("everyone");
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [users, setUsers] = useState<Page<Recipient>>();
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const action = useAction();
  useEffect(() => {
    if (audience !== "selected") return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<Page<Recipient>>(
        "notices/recipients?" +
          new URLSearchParams({ q, offset: String(offset) }),
        { signal: controller.signal },
      )
        .then((data) => {
          setUsers(data);
          setError("");
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setError(messageFor(failure));
        });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [audience, offset, q]);

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const userIds = Object.keys(selected);
    if (
      !window.confirm(
        audience === "everyone"
          ? "Отправить уведомление всем пользователям?"
          : "Отправить уведомление выбранным пользователям?",
      )
    )
      return;
    setResult("");
    void action.run(async () => {
      const response = await write<{ count: number }>("notices", "POST", {
        title: fields.get("title"),
        body: fields.get("body"),
        audience,
        ...(audience === "selected" && { userIds }),
      });
      setResult(
        response.count
          ? "Получателей — " + response.count + "."
          : "Выбранные получатели недоступны.",
      );
      if (response.count) {
        form.reset();
        setSelected({});
        onSent();
      }
    });
  }
  return (
    <form className="panel stack" onSubmit={send}>
      <h2>Создать уведомление</h2>
      <label>
        Заголовок <input name="title" maxLength={120} required />
      </label>
      <label>
        Сообщение <textarea name="body" maxLength={4000} rows={5} required />
      </label>
      <label>
        Получатели
        <select
          aria-label="Получатели"
          value={audience}
          onChange={(event) =>
            setAudience(
              event.target.value === "selected" ? "selected" : "everyone",
            )
          }
        >
          <option value="everyone">Все пользователи</option>
          <option value="selected">Выбранные пользователи</option>
        </select>
      </label>
      {audience === "selected" && (
        <div className="stack">
          <label>
            Поиск по имени или почте
            <input
              maxLength={100}
              value={q}
              onChange={(event) => {
                setQ(event.target.value);
                setOffset(0);
              }}
            />
          </label>
          <p>Выбрано — {Object.keys(selected).length}</p>
          <div className="check-list">
            {users?.items.map(({ id, displayName, email }) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={Object.hasOwn(selected, id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelected((value) => {
                      const next = { ...value };
                      if (checked) next[id] = displayName;
                      else delete next[id];
                      return next;
                    });
                  }}
                />
                <span>
                  {displayName} · {email}
                </span>
              </label>
            ))}
          </div>
          {users?.items.length === 0 && <p>Пользователи не найдены.</p>}
          <Pagination
            offset={offset}
            nextOffset={users?.nextOffset ?? null}
            onChange={setOffset}
          />
          {Object.keys(selected).length > 0 && (
            <div className="actions">
              {Object.entries(selected).map(([id, name]) => (
                <button
                  className="outline"
                  type="button"
                  key={id}
                  onClick={() =>
                    setSelected((value) => {
                      const next = { ...value };
                      delete next[id];
                      return next;
                    })
                  }
                  aria-label={"Исключить " + name}
                >
                  {name} ×
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <button
        disabled={
          action.busy ||
          (audience === "selected" && !Object.keys(selected).length)
        }
      >
        Отправить уведомление
      </button>
      {result && <p role="status">{result}</p>}
      <ErrorNotice>{error || action.error}</ErrorNotice>
    </form>
  );
}
