import { PersonalReports } from "./personal-reports-ui";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ApiError, api, messageFor, type Account } from "./api";
import { Admin } from "./admin-ui";
import {
  ExtensionBanner,
  ExtensionSetup,
  useCompanionStatus,
} from "./extension-setup-ui";
import { Notices } from "./notices-ui";
import { canOpenDailyLinks, DailyLinks } from "./daily-links-ui";
import {
  ErrorNotice,
  InviteForm,
  Security,
  useAction,
  type Access,
} from "./security-ui";
import { ReportHistory, Tasks } from "./monitoring-ui";
import { Operations, usePresence } from "./operations-ui";
import { ReportsWorkspace, type ReportsSection } from "./reports-ui";
import { Integration } from "./integration-ui";
import { Schedules } from "./schedules-ui";
import { useSessionSelection } from "./session-selection";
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

function Workspace({
  account,
  onSignedOut,
}: {
  account: Account;
  onSignedOut(message?: string): void;
}) {
  const initialVersion =
    new URLSearchParams(location.search).get("report") ?? undefined;
  const [savedPage, selectPage] = useSessionSelection<string>(
    account.id + ".page",
    "reports",
  );
  const [savedSection, setReportsSection] = useSessionSelection<ReportsSection>(
    account.id + ".reports",
    "profile",
    ["profile", "daily", "tasks", "history", "people"],
  );
  const [reportProfile, setReportProfile] = useSessionSelection<string>(
    account.id + ".profile",
    "",
  );
  // A shared report URL takes precedence at entry, until the visitor navigates elsewhere.
  const [reportLink, setReportLink] = useState(initialVersion);
  const page = reportLink ? "reports" : savedPage;
  const reportsSection = reportLink ? "profile" : savedSection;
  function setPage(value: string) {
    setReportLink(undefined);
    selectPage(value);
    const url = new URL(location.href);
    if (url.searchParams.has("report")) {
      url.searchParams.delete("report");
      history.replaceState(history.state, "", url);
    }
  }
  const [menuOpen, setMenuOpen] = useState(false);
  const [access, setAccess] = useState<Access>();
  const [loadError, setLoadError] = useState("");
  const [accessRevision, setAccessRevision] = useState(0);
  const action = useAction();

  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function refreshAccess() {
      if (loading) return;
      loading = true;
      try {
        const next = await api<Access>("account/access", {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setAccess((previous) =>
          JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
        );
        setLoadError("");
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSignedOut();
        else setLoadError(messageFor(failure));
      } finally {
        loading = false;
      }
    }

    void refreshAccess();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshAccess();
    }, 15_000);
    window.addEventListener("focus", refreshAccess);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshAccess);
    };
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
      "admin.settings.manage",
    );
  const extension = has("companion.connect", "daily_links.view");
  const canReports = hasProfile("profiles.view") && hasProfile("reports.view");
  const canProfiles = hasProfile("profiles.view", "profiles.create_custom");
  const canTasks =
    hasProfile("profiles.view") &&
    hasProfile("tasks.view_own", "tasks.view_all");
  const canDaily = canOpenDailyLinks(permissions, access?.administrator);
  const canManageQueue =
    hasProfile("tasks.view_all") || (!canProfiles && canTasks);
  const canBrowseOwners = canReports && hasProfile("reports.view_all");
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
    { id: "reports", name: "Отчёты", show: canProfiles || canDaily },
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
  const visibleReportSection =
    (reportsSection === "daily" && canDaily) ||
    (reportsSection === "tasks" && canManageQueue) ||
    (reportsSection === "history" && canReports) ||
    (reportsSection === "people" && canBrowseOwners)
      ? reportsSection
      : canProfiles
        ? "profile"
        : "daily";
  const reportGate = access?.reportExtension;
  const showReportGate =
    current === "reports" &&
    visibleReportSection !== "daily" &&
    visibleReportSection !== "tasks" &&
    reportGate &&
    reportGate.status !== "connected";
  usePresence(
    current !== "reports"
      ? current
      : visibleReportSection === "daily"
        ? "daily-links"
        : visibleReportSection === "tasks"
          ? "tasks"
          : "reports",
  );
  const companion = useCompanionStatus(extension);

  function openReports(section: ReportsSection) {
    setPage("reports");
    setReportsSection(section);
    setMenuOpen(false);
  }

  return (
    <div className="workspace-frame">
      <header className="bar workspace-bar">
        <div className="workspace-top">
          <div className="workspace-brand">
            <div
              className="workspace-menu-wrap"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setMenuOpen(false);
                  event.currentTarget.querySelector("button")?.focus();
                }
              }}
            >
              <button
                type="button"
                className="outline workspace-menu-trigger"
                aria-expanded={menuOpen}
                aria-controls="workspace-menu"
                onClick={() => setMenuOpen((opened) => !opened)}
              >
                <span className="workspace-hamburger" aria-hidden="true" />
                Меню
              </button>
              <nav
                id="workspace-menu"
                className="workspace-menu"
                aria-label="Основная навигация"
                hidden={!menuOpen}
              >
                {tabs.map((tab) =>
                  tab.id === "reports" ? (
                    <div key={tab.id} className="workspace-report-links">
                      <button
                        className="secondary"
                        aria-current={
                          current === "reports" &&
                          visibleReportSection === "profile"
                            ? "page"
                            : undefined
                        }
                        onClick={() =>
                          openReports(canProfiles ? "profile" : "daily")
                        }
                      >
                        Отчёты
                      </button>
                      {canDaily && (
                        <button
                          className="secondary"
                          aria-current={
                            current === "reports" &&
                            visibleReportSection === "daily"
                              ? "page"
                              : undefined
                          }
                          onClick={() => openReports("daily")}
                        >
                          Ежедневные DOCX
                        </button>
                      )}
                      {canManageQueue && (
                        <button
                          className="secondary"
                          aria-current={
                            current === "reports" &&
                            visibleReportSection === "tasks"
                              ? "page"
                              : undefined
                          }
                          onClick={() => openReports("tasks")}
                        >
                          Очередь заданий
                        </button>
                      )}
                      {canReports && (
                        <button
                          className="secondary"
                          aria-current={
                            current === "reports" &&
                            visibleReportSection === "history"
                              ? "page"
                              : undefined
                          }
                          onClick={() => openReports("history")}
                        >
                          История общих отчётов
                        </button>
                      )}
                      {canBrowseOwners && (
                        <button
                          className="secondary"
                          aria-current={
                            current === "reports" &&
                            visibleReportSection === "people"
                              ? "page"
                              : undefined
                          }
                          onClick={() => openReports("people")}
                        >
                          Отчёты пользователей
                        </button>
                      )}
                    </div>
                  ) : (
                    <button
                      key={tab.id}
                      className="secondary"
                      aria-current={current === tab.id ? "page" : undefined}
                      onClick={() => {
                        setPage(tab.id);
                        setMenuOpen(false);
                      }}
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
                  ),
                )}
              </nav>
            </div>
            <Brand />
          </div>
          <div className="actions workspace-account">
            {access && (
              <button
                type="button"
                className="outline workspace-notices"
                aria-current={current === "notifications" ? "page" : undefined}
                onClick={() => {
                  setMenuOpen(false);
                  setPage("notifications");
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  aria-hidden="true"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M18 8a6 6 0 0 0-12 0c0 5-2 6-2 8h16c0-2-2-3-2-8M10 20a2 2 0 0 0 4 0" />
                </svg>
                <span className="workspace-notices-label">Уведомления</span>
                <span
                  aria-live="polite"
                  className={unread ? "notice-count" : "sr-only"}
                >
                  <span className="sr-only">Непрочитанных: </span>
                  {unread > 99 ? "99+" : unread}
                </span>
              </button>
            )}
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
      </header>
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      {!access && !loadError && (
        <p className="catalog" role="status">
          Загружаем меню…
        </p>
      )}
      {access && extension && current !== "extension" && !showReportGate && (
        <ExtensionBanner
          known={access.companionPaired || companion.seen}
          status={companion.status}
          onSetup={() => setPage("extension")}
        />
      )}
      {showReportGate && (
        <main className="catalog">
          <section
            className="panel stack"
            aria-labelledby="report-access-title"
          >
            <h1 id="report-access-title">
              Подключите расширение для доступа к отчётам
            </h1>
            <p role="status">
              {reportGate.status === "permission"
                ? "Обратитесь к администратору, чтобы получить право на подключение расширения."
                : reportGate.status === "outdated"
                  ? `Подключена другая версия. Установите версию ${reportGate.version} и дождитесь её подключения.`
                  : `Установите или включите расширение версии ${reportGate.version} и подключите его к своей учётной записи.`}
            </p>
            {extension && (
              <>
                <p>Отчёты откроются автоматически после подключения.</p>
                <div className="actions">
                  <a
                    className="primary-link"
                    href="/downloads/companion.zip"
                    download
                  >
                    Скачать расширение
                  </a>
                  <button
                    className="outline"
                    type="button"
                    onClick={() => setPage("extension")}
                  >
                    Инструкция с картинками
                  </button>
                </div>
              </>
            )}
          </section>
        </main>
      )}
      {access && current === "reports" && !showReportGate && (
        <ReportsWorkspace
          initialVersion={reportLink}
          accountId={account.id}
          onCloseReport={() => openReports("profile")}
          section={visibleReportSection}
          canCreate={has("profiles.create_custom")}
          canProfiles={canProfiles}
          selected={reportProfile}
          onSelect={setReportProfile}
          onProfiles={() => openReports("profile")}
          onDaily={canDaily ? () => openReports("daily") : undefined}
          sectionContent={
            visibleReportSection === "daily" ? (
              <DailyLinks
                permissions={permissions}
                administrator={access.administrator}
              />
            ) : visibleReportSection === "tasks" ? (
              <Tasks />
            ) : visibleReportSection === "history" ? (
              <ReportHistory />
            ) : visibleReportSection === "people" ? (
              <PersonalReports browseUsers />
            ) : undefined
          }
        />
      )}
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
      {current === "admin" && access && (
        <Admin access={access} accountId={account.id} />
      )}
    </div>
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
