import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  ApiError,
  api,
  messageFor,
  type Account,
  type Profile,
  type ProfileDetail,
} from "./api";
import "./styles.css";

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark" aria-hidden="true" />
      Google Region Monitor
    </div>
  );
}

function Login({ onLogin }: { onLogin(account: Account): void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true);
    setError("");
    try {
      onLogin(
        await api<Account>("account/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: fields.get("email"),
            password: fields.get("password"),
          }),
        }),
      );
    } catch (failure) {
      setError(messageFor(failure));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="login">
      <aside className="login-art" aria-label="Google Region Monitor">
        <Brand />
        <div className="globe" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
        </div>
        <div className="art-caption">
          Мониторинг поисковой выдачи по странам
        </div>
      </aside>
      <section className="login-content">
        <form
          onSubmit={submit}
          className="login-form"
          aria-labelledby="login-title"
        >
          <h1 id="login-title">Вход в систему</h1>
          <p>Учётные записи выдаёт администратор.</p>
          <label htmlFor="email">Электронная почта</label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            maxLength={254}
          />
          <label htmlFor="password">Пароль</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={128}
          />
          {error && (
            <div role="alert" className="error">
              {error}
            </div>
          )}
          <button disabled={pending}>
            {pending ? "Выполняется вход…" : "Войти"}
          </button>
        </form>
      </section>
    </main>
  );
}

function ProfileSheet({ profile }: { profile: ProfileDetail }) {
  const { config } = profile;
  const resultLangs = Array.isArray(config.resultLangs)
    ? config.resultLangs.join(", ")
    : config.resultLangs;
  const queryGroups = config.queryGroups?.length
    ? config.queryGroups
    : [{ name: "Запросы", queries: config.queries ?? [] }];

  return (
    <article className="sheet">
      <h2>{profile.name}</h2>
      {config.profileGroup && (
        <p className="profile-group">{config.profileGroup}</p>
      )}
      <dl>
        <div>
          <dt>Регион</dt>
          <dd>{config.region || "—"}</dd>
        </div>
        <div>
          <dt>Язык интерфейса</dt>
          <dd>{config.interfaceLang || "—"}</dd>
        </div>
        <div>
          <dt>Языки результатов</dt>
          <dd>{resultLangs || "—"}</dd>
        </div>
        <div>
          <dt>Версия профиля</dt>
          <dd>{profile.revision}</dd>
        </div>
      </dl>
      <h3>Поисковые запросы</h3>
      {queryGroups.map((group, index) => (
        <details key={group.name + index} open={index === 0}>
          <summary>
            {group.name} <span>({group.queries.length})</span>
          </summary>
          <ul>
            {group.queries.map((query, queryIndex) => (
              <li key={queryIndex}>{query}</li>
            ))}
          </ul>
        </details>
      ))}
      <h3>Фильтры доменов</h3>
      <dl>
        <div>
          <dt>Разрешённые</dt>
          <dd>{config.allowedDomains?.join(", ") || "—"}</dd>
        </div>
        <div>
          <dt>Исключённые</dt>
          <dd>{config.excludedDomains?.join(", ") || "—"}</dd>
        </div>
      </dl>
    </article>
  );
}

function Catalog({
  account,
  onLogout,
}: {
  account: Account;
  onLogout(): void;
}) {
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [selected, setSelected] = useState("");
  const [profile, setProfile] = useState<ProfileDetail>();
  const [filter, setFilter] = useState("");
  const [profileError, setProfileError] = useState("");
  const [detailRetry, setDetailRetry] = useState(0);
  const [error, setError] = useState("");
  const [logoutBusy, setLogoutBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<Profile[]>("profiles", { signal: controller.signal })
      .then((items) => {
        if (controller.signal.aborted) return;
        setProfiles(items);
        setSelected(items[0]?.id ?? "");
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) onLogout();
        else setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [onLogout]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    void api<ProfileDetail>("profiles/" + encodeURIComponent(selected), {
      signal: controller.signal,
    })
      .then((item) => {
        if (!controller.signal.aborted) setProfile(item);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) onLogout();
        else setProfileError(messageFor(failure));
      });
    return () => controller.abort();
  }, [selected, detailRetry, onLogout]);

  async function logout() {
    setLogoutBusy(true);
    try {
      await api("account/logout", { method: "POST" });
      onLogout();
    } catch (failure) {
      setError(messageFor(failure));
    } finally {
      setLogoutBusy(false);
    }
  }

  const visible = profiles?.filter(({ id, name }) =>
    (id + " " + name)
      .toLocaleLowerCase("ru")
      .includes(filter.trim().toLocaleLowerCase("ru")),
  );

  return (
    <>
      <header className="bar">
        <Brand />
        <div>
          <span>{account.displayName}</span>
          <button className="secondary" onClick={logout} disabled={logoutBusy}>
            Выйти
          </button>
        </div>
      </header>
      <main className="catalog">
        <h1>Профили стран</h1>
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        {profiles ? (
          <div className="catalog-grid">
            <section aria-label="Каталог профилей" className="profile-menu">
              <label htmlFor="filter">Поиск профиля</label>
              <input
                id="filter"
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              <ul>
                {visible?.map((item) => (
                  <li key={item.id}>
                    <button
                      className="profile-button"
                      aria-pressed={selected === item.id}
                      onClick={() => {
                        if (item.id === selected && profileError)
                          setDetailRetry((attempt) => attempt + 1);
                        if (item.id !== selected) setProfile(undefined);
                        setProfileError("");
                        setSelected(item.id);
                      }}
                    >
                      {item.name}
                    </button>
                  </li>
                ))}
              </ul>
              {!visible?.length && (
                <p role="status">
                  {filter
                    ? "По вашему запросу ничего не найдено."
                    : "Доступных профилей пока нет."}
                </p>
              )}
            </section>
            {selected &&
              (profileError ? (
                <p role="alert" className="error">
                  {profileError}
                </p>
              ) : profile?.id === selected ? (
                <ProfileSheet key={profile.id} profile={profile} />
              ) : (
                <p role="status">Загружаем профиль…</p>
              ))}
          </div>
        ) : (
          !error && <p role="status">Загружаем профили…</p>
        )}
      </main>
    </>
  );
}

function App() {
  const [account, setAccount] = useState<Account | null | undefined>();
  const [connectionError, setConnectionError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void api<Account>("account/me", { signal: controller.signal })
      .then(setAccount)
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          setAccount(null);
        else setConnectionError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);

  const onLogout = useCallback(() => setAccount(null), []);
  if (connectionError) {
    return (
      <main className="status-page">
        <p role="alert">{connectionError}</p>
        <button onClick={() => location.reload()}>Повторить</button>
      </main>
    );
  }
  if (account === undefined)
    return (
      <main className="status-page" role="status">
        Загружаем…
      </main>
    );
  return account ? (
    <Catalog account={account} onLogout={onLogout} />
  ) : (
    <Login onLogin={setAccount} />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
