import { Pagination, pageSize } from "./pagination";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { api, ApiError, messageFor, write } from "./api";

export type Access = {
  permissions: string[];
  scopedPermissions: string[];
  system: boolean;
  administrator: boolean;
  companionPaired: boolean;
  reportExtension?: {
    version: string;
    status: "permission" | "connected" | "outdated" | "offline";
  };
};

export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run<T>(action: () => Promise<T>, formatError = messageFor) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      return await action();
    } catch (failure) {
      setError(formatError(failure));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return { busy, error, run };
}

export function ErrorNotice({ children }: { children: ReactNode }) {
  return children ? (
    <p className="error" role="alert">
      {children}
    </p>
  ) : null;
}

const dateFormat = {
  short: new Intl.DateTimeFormat("ru", {
    dateStyle: "medium",
    timeStyle: "short",
  }),
  medium: new Intl.DateTimeFormat("ru", {
    dateStyle: "medium",
    timeStyle: "medium",
  }),
};
export function dateLabel(
  value: string,
  timeStyle: "short" | "medium" = "short",
) {
  return dateFormat[timeStyle].format(new Date(value));
}

export function InviteForm({
  token,
  onDone,
}: {
  token: string;
  onDone(): void;
}) {
  const action = useAction();
  const [mismatch, setMismatch] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const password = fields.get("password");
    if (password !== fields.get("repeat")) {
      setMismatch("Пароли не совпадают.");
      return;
    }
    setMismatch("");
    void action.run(
      async () => {
        await write("account/invitation/accept", "POST", { token, password });
        onDone();
      },
      (failure) =>
        failure instanceof ApiError && failure.status === 404
          ? "Ссылка истекла, была заменена или уже использована. Запросите новое приглашение."
          : messageFor(failure),
    );
  }

  return (
    <main className="status-page">
      <form className="panel stack invite-panel" onSubmit={submit}>
        <h1>Установить пароль</h1>
        <p>
          Придумайте пароль от 15 символов для входа в Google Region Monitor.
        </p>
        <label>
          Новый пароль
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={15}
            maxLength={128}
            required
          />
        </label>
        <label>
          Повторите пароль
          <input
            name="repeat"
            type="password"
            autoComplete="new-password"
            minLength={15}
            maxLength={128}
            required
          />
        </label>
        <ErrorNotice>{mismatch || action.error}</ErrorNotice>
        <button disabled={action.busy}>Установить пароль</button>
      </form>
    </main>
  );
}

type ActiveSession = {
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
};

export function CompanionKey({ permissions }: { permissions: string[] }) {
  const action = useAction();
  const [token, setToken] = useState("");
  const scopes = ["companion.connect", "daily_links.view"].filter((scope) =>
    permissions.includes(scope),
  );
  if (!permissions.includes("api.tokens.manage_self") || !scopes.length)
    return null;
  return (
    <section className="panel stack">
      <h2>Подключение расширения</h2>
      <p>
        Создайте ключ и вставьте его в расширение Google Region Monitor. Ключ
        действует 90 дней.
      </p>
      <button
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            const result = await write<{ token: string }>(
              "account/api-tokens",
              "POST",
              {
                name: "Расширение Google Region Monitor",
                scopes,
                expiresInDays: 90,
              },
            );
            setToken(result.token);
          })
        }
      >
        Создать ключ для расширения
      </button>
      {token && (
        <label>
          Ключ для расширения
          <input
            readOnly
            value={token}
            onFocus={(event) => event.target.select()}
            autoComplete="off"
          />
        </label>
      )}
      <ErrorNotice>{action.error}</ErrorNotice>
    </section>
  );
}

export function Security({
  onSignedOut,
  permissions,
}: {
  permissions: string[];
  onSignedOut(message?: string): void;
}) {
  const action = useAction();
  const [offset, setOffset] = useState(0);
  const [sessions, setSessions] = useState<ActiveSession[]>([]);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<ActiveSession[]>("account/sessions", { signal: controller.signal })
      .then(setSessions)
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);

  function change(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void action.run(
      async () => {
        await write("account/password", "POST", {
          currentPassword: fields.get("currentPassword"),
          password: fields.get("password"),
        });
        onSignedOut("Пароль изменён. Войдите снова.");
      },
      (failure) => {
        if (failure instanceof ApiError && failure.status === 401)
          return "Проверьте текущий пароль и активность сеанса.";
        if (failure instanceof ApiError && failure.status === 400)
          return "Используйте новый пароль от 15 символов.";
        return messageFor(failure);
      },
    );
  }

  return (
    <main className="catalog stack">
      <h1>Безопасность</h1>
      <div className="manage-grid">
        <form className="panel stack" onSubmit={change}>
          <h2>Смена пароля</h2>
          <p>После смены пароля все активные сеансы завершатся.</p>
          <label>
            Текущий пароль
            <input
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              maxLength={128}
              required
            />
          </label>
          <label>
            Новый пароль
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={15}
              maxLength={128}
              required
            />
          </label>
          <button disabled={action.busy}>Сменить пароль</button>
        </form>
        <section className="panel stack">
          <h2>Активные сеансы</h2>
          <ErrorNotice>{loadError}</ErrorNotice>
          <ul className="record-list">
            {sessions.slice(offset, offset + pageSize).map((session) => (
              <li key={session.id}>
                <div className="stack compact">
                  <strong>
                    {session.current
                      ? "Текущий сеанс"
                      : dateLabel(session.createdAt)}
                  </strong>
                  <span>Истекает {dateLabel(session.expiresAt)}</span>
                </div>
                <button
                  type="button"
                  className="outline"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await write(
                        "account/sessions/" + session.id + "/revoke",
                        "POST",
                      );
                      if (session.current) onSignedOut();
                      else
                        setSessions((items) =>
                          items.filter((item) => item.id !== session.id),
                        );
                    })
                  }
                >
                  Завершить
                </button>
              </li>
            ))}
          </ul>
          <Pagination
            offset={offset}
            nextOffset={
              sessions.length > offset + pageSize ? offset + pageSize : null
            }
            onChange={setOffset}
          />
        </section>
        <ErrorNotice>{action.error}</ErrorNotice>
      </div>
      <CompanionKey permissions={permissions} />
    </main>
  );
}
