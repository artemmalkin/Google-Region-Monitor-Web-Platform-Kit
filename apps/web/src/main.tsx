import { PersonalReports } from "./personal-reports-ui";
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
import { Admin } from "./admin-ui";
import {
  ExtensionBanner,
  ExtensionSetup,
  useCompanionStatus,
} from "./extension-setup-ui";
import { Notices } from "./notices-ui";
import { canOpenDailyLinks, DailyLinks } from "./daily-links-ui";
import { ProfileCreate, ProfileEditor } from "./profile-editor";
import {
  ErrorNotice,
  InviteForm,
  Security,
  useAction,
  type Access,
} from "./security-ui";
import { ProfileMonitoring, Tasks } from "./monitoring-ui";
import { Operations, presenceNotice, usePresence } from "./operations-ui";
import { ReportsWorkspace } from "./reports-ui";
import { groupProfiles } from "./profile-groups";
import { Integration } from "./integration-ui";
import { Schedules } from "./schedules-ui";
import "./styles.css";

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark" aria-hidden="true" />
      Google Region Monitor
    </div>
  );
}

function Login({
  onLogin,
  notice,
}: {
  onLogin(account: Account): void;
  notice?: string;
}) {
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
          <p>{presenceNotice}</p>
          {notice && (
            <p className="success" role="status">
              {notice}
            </p>
          )}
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
      <p className="profile-id">
        ID профиля <code>{profile.id}</code>
      </p>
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
  access,
  onLogout,
  onTasks,
}: {
  access?: Access;
  onLogout(): void;
  onTasks(): void;
}) {
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [selected, setSelected] = useState("");
  const [profile, setProfile] = useState<ProfileDetail>();
  const [filter, setFilter] = useState("");
  const [profileError, setProfileError] = useState("");
  const [detailRetry, setDetailRetry] = useState(0);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);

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

  function updateProfile(updated: Profile) {
    setProfiles((previous) =>
      [
        ...(previous ?? []).filter((item) => item.id !== updated.id),
        {
          ...updated,
          profileGroup:
            updated.profileGroup ??
            previous?.find(({ id }) => id === updated.id)?.profileGroup,
        },
      ].sort((a, b) => a.name.localeCompare(b.name, "ru")),
    );
    setSelected(updated.id);
    setCreating(false);
    setProfileError("");
    setProfile(undefined);
    setDetailRetry((attempt) => attempt + 1);
  }

  const visible = profiles?.filter(({ id, name }) =>
    (id + " " + name)
      .toLocaleLowerCase("ru")
      .includes(filter.trim().toLocaleLowerCase("ru")),
  );

  return (
    <>
      <main className="catalog">
        <div className="page-heading">
          <h1>Профили стран</h1>
          {access?.permissions.includes("profiles.create_custom") && (
            <button onClick={() => setCreating(true)}>
              Новый личный профиль
            </button>
          )}
        </div>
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
              {groupProfiles(visible ?? []).map(([group, entries]) => (
                <section key={group}>
                  <h2>{group || "Без группы"}</h2>
                  <ul>
                    {entries.map((item) => (
                      <li key={item.id}>
                        <button
                          className="profile-button"
                          aria-pressed={selected === item.id}
                          onClick={() => {
                            if (item.id === selected && profileError)
                              setDetailRetry((attempt) => attempt + 1);
                            if (item.id !== selected) setProfile(undefined);
                            setProfileError("");
                            setCreating(false);
                            setSelected(item.id);
                          }}
                        >
                          {item.name}
                          {item.visibility === "PRIVATE" && (
                            <span className="profile-label">Личный</span>
                          )}
                          {!item.isActive && (
                            <span className="profile-label">Архив</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
              {!visible?.length && (
                <p role="status">
                  {filter
                    ? "По вашему запросу ничего не найдено."
                    : "Доступных профилей пока нет."}
                </p>
              )}
            </section>
            {creating ? (
              <ProfileCreate
                onCreated={updateProfile}
                onCancel={() => setCreating(false)}
              />
            ) : (
              selected &&
              (profileError ? (
                <p role="alert" className="error">
                  {profileError}
                </p>
              ) : profile?.id === selected ? (
                <div className="stack">
                  <ProfileSheet key={profile.id} profile={profile} />
                  <ProfileMonitoring
                    key={profile.id + profile.revision}
                    profile={profile}
                    onTasks={onTasks}
                  />
                  {profile.canEdit && (
                    <ProfileEditor
                      key={profile.id}
                      profile={profile}
                      onChanged={updateProfile}
                    />
                  )}
                </div>
              ) : (
                <p role="status">Загружаем профиль…</p>
              ))
            )}
          </div>
        ) : (
          !error && <p role="status">Загружаем профили…</p>
        )}
      </main>
    </>
  );
}

function Workspace({
  account,
  onSignedOut,
}: {
  account: Account;
  onSignedOut(message?: string): void;
}) {
  const initialVersion =
    new URLSearchParams(location.search).get("report") ?? undefined;
  const [page, setPage] = useState(initialVersion ? "reports" : "catalog");
  const [access, setAccess] = useState<Access>();
  const [loadError, setLoadError] = useState("");
  const [accessRevision, setAccessRevision] = useState(0);
  const action = useAction();

  useEffect(() => {
    const controller = new AbortController();
    void api<Access>("account/access", { signal: controller.signal })
      .then(setAccess)
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSignedOut();
        else setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, [onSignedOut, accessRevision]);

  const permissions = access?.permissions ?? [];
  const has = (...keys: string[]) =>
    keys.some((key) => permissions.includes(key));
  const hasProfile = (...keys: string[]) =>
    has(...keys) ||
    keys.some((key) => access?.scopedPermissions?.includes(key));
  const admin = has(
    "admin.users.manage",
    "admin.groups.manage",
    "admin.permissions.manage",
    "admin.logs.view",
  );
  const operations =
    Boolean(access?.system) ||
    has(
      "admin.presence.view",
      "admin.system_monitor.view",
      "admin.report_retention.manage",
    );
  const extension = has("companion.connect", "daily_links.view");
  const canReports = hasProfile("profiles.view") && hasProfile("reports.view");
  const [unread, setUnread] = useState(0);
  const refreshUnread = useCallback(() => {
    void api<{ count: number }>("notices/unread")
      .then(({ count }) => setUnread(count))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    refreshUnread();
    const timer = window.setInterval(refreshUnread, 20_000);
    return () => window.clearInterval(timer);
  }, [refreshUnread]);

  const tabs = [
    {
      id: "catalog",
      name: "Профили",
      show: hasProfile("profiles.view", "profiles.create_custom"),
    },
    { id: "reports", name: "Отчёты", show: canReports },
    { id: "my-reports", name: "Мои отчёты", show: canReports },
    {
      id: "tasks",
      name: "Задания",
      show:
        hasProfile("profiles.view") &&
        hasProfile("tasks.view_own", "tasks.view_all"),
    },
    {
      id: "daily-links",
      name: "Ежедневные отчёты",
      show: canOpenDailyLinks(permissions, access?.administrator),
    },
    {
      id: "schedules",
      name: "Расписания",
      show: has("admin.schedules.manage"),
    },
    {
      id: "integration",
      name: "API и расходы",
      show: has(
        "api.tokens.manage_self",
        "api.tasks.read",
        "api.reports.read",
        "api.reports.generate",
        "admin.costs.view",
        "admin.logs.view",
        "admin.settings.manage",
        "reports.generate_profile",
        "reports.generate_custom_query",
      ),
    },
    { id: "operations", name: "Состояние системы", show: operations },
    { id: "admin", name: "Администрирование", show: admin },
    { id: "notifications", name: "Уведомления", show: true },
    { id: "extension", name: "Расширение", show: extension },
    { id: "security", name: "Безопасность", show: true },
  ].filter((tab) => tab.show);
  const current = tabs.some((tab) => tab.id === page)
    ? page
    : (tabs[0]?.id ?? "security");
  usePresence(current);
  const companion = useCompanionStatus(extension);

  return (
    <>
      <header className="bar workspace-bar">
        <div className="workspace-top">
          <Brand />
          <div className="actions workspace-account">
            <span>{account.displayName}</span>
            <button
              className="secondary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await api("account/logout", { method: "POST" });
                  onSignedOut();
                })
              }
            >
              Выйти
            </button>
          </div>
        </div>
        <nav className="workspace-nav" aria-label="Основная навигация">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              className="secondary"
              aria-pressed={current === tab.id}
              onClick={() => setPage(tab.id)}
            >
              {tab.name}
              {tab.id === "notifications" && unread > 0 && (
                <span
                  className="notice-count"
                  aria-label={"Непрочитанных — " + unread}
                >
                  {unread > 99 ? "99+" : unread}
                </span>
              )}
            </button>
          ))}
        </nav>
      </header>
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      {!access && !loadError && (
        <p className="catalog" role="status">
          Загружаем меню…
        </p>
      )}
      {access && extension && current !== "extension" && (
        <ExtensionBanner
          known={access.companionPaired || companion.seen}
          status={companion.status}
          onSetup={() => setPage("extension")}
        />
      )}
      {access && current === "catalog" && (
        <Catalog
          access={access}
          onLogout={onSignedOut}
          onTasks={() => setPage("tasks")}
        />
      )}
      {current === "tasks" && <Tasks />}
      {current === "reports" && (
        <ReportsWorkspace
          initialVersion={initialVersion}
          onTasks={() => setPage("tasks")}
        />
      )}
      {current === "my-reports" && <PersonalReports />}
      {current === "integration" && <Integration permissions={permissions} />}
      {current === "schedules" && <Schedules />}
      {access && current === "notifications" && (
        <Notices
          canSend={has("admin.notices.send")}
          unread={unread}
          onChange={refreshUnread}
        />
      )}
      {current === "extension" && (
        <ExtensionSetup permissions={permissions} status={companion.status} />
      )}
      {access && current === "security" && (
        <Security onSignedOut={onSignedOut} permissions={permissions} />
      )}
      {current === "daily-links" && access && (
        <DailyLinks
          permissions={permissions}
          administrator={access.administrator}
        />
      )}
      {current === "operations" && access && (
        <Operations
          permissions={permissions}
          systemAdmin={access.system}
          onImported={(signInAgain) => {
            if (signInAgain)
              onSignedOut("Данные восстановлены. Войдите в сайт снова.");
            else setAccessRevision((value) => value + 1);
          }}
        />
      )}
      {current === "admin" && access && <Admin access={access} />}
    </>
  );
}

function App() {
  const [account, setAccount] = useState<Account | null | undefined>();
  const [token, setToken] = useState(() =>
    new URLSearchParams(location.hash.slice(1)).get("invite"),
  );
  const [notice, setNotice] = useState("");
  const [connectionError, setConnectionError] = useState("");

  useEffect(() => {
    if (token !== null) return;
    if (account !== undefined) return;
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
  }, [token, account]);

  const onSignedOut = useCallback((message = "") => {
    setAccount(null);
    setNotice(message);
  }, []);

  if (token !== null)
    return (
      <InviteForm
        token={token}
        onDone={() => {
          history.replaceState(null, "", location.pathname + location.search);
          setToken(null);
          onSignedOut("Пароль установлен. Войдите в систему.");
        }}
      />
    );
  if (connectionError)
    return (
      <main className="status-page">
        <p role="alert">{connectionError}</p>
        <button onClick={() => location.reload()}>Повторить</button>
      </main>
    );
  if (account === undefined)
    return (
      <main className="status-page" role="status">
        Загружаем…
      </main>
    );
  return account ? (
    <Workspace account={account} onSignedOut={onSignedOut} />
  ) : (
    <Login
      notice={notice}
      onLogin={(next) => {
        setNotice("");
        setAccount(next);
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
