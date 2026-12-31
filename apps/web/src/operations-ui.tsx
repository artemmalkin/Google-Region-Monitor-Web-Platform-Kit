import { SystemJobs, SystemProcesses, SystemResources } from "./system-panels";
import { DataTransfer } from "./data-transfer-ui";
import { Pagination, pageSize } from "./pagination";
import { ReportPolicy } from "./report-policy-ui";
import { GotoSettings } from "./goto-policy-ui";
import { TaskLoad } from "./load-ui";
import { RssTrafficPanel } from "./rss-network-ui";
import { useEffect, useRef, useState } from "react";
import { api, messageFor } from "./api";
import { ErrorNotice } from "./security-ui";

export const presenceNotice =
  "Администратор видит ваш статус, открытый раздел этого сайта и время последнего визита.";

const pages: Record<string, string> = {
  catalog: "Профили",
  security: "Безопасность",
  tasks: "Задания",
  reports: "Отчёты",
  "my-reports": "Мои отчёты",
  integration: "API и расходы",
  schedules: "Расписания",
  admin: "Администрирование",
  operations: "Состояние системы",
  "daily-links": "Ежедневные отчёты",
  extension: "Расширение",
  notifications: "Уведомления",
};

export function usePresence(page: string) {
  const tabId = useRef<string | null>(null);
  const sequence = useRef(0);
  useEffect(() => {
    tabId.current ??= crypto.randomUUID();
    let activity = true;
    const controller = new AbortController();
    function pulse() {
      const focused =
        document.visibilityState === "visible" && document.hasFocus();
      const active = focused && activity;
      if (active) activity = false;
      void api("account/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tabId: tabId.current,
          page,
          sequence: ++sequence.current,
          focused,
          active,
        }),
        signal: controller.signal,
      }).catch(() => undefined);
    }
    function markActivity() {
      activity = true;
    }
    function focus() {
      markActivity();
      pulse();
    }
    window.addEventListener("pointerdown", markActivity);
    window.addEventListener("scroll", markActivity, {
      passive: true,
      capture: true,
    });
    window.addEventListener("focus", focus);
    window.addEventListener("blur", pulse);
    document.addEventListener("visibilitychange", pulse);
    const timer = window.setInterval(pulse, 25_000);
    pulse();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("pointerdown", markActivity);
      window.removeEventListener("scroll", markActivity, true);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", pulse);
      document.removeEventListener("visibilitychange", pulse);
    };
  }, [page]);
}

type PresenceStatus = "online" | "idle" | "offline";
type Tab = {
  tabId: string;
  page: string;
  status: PresenceStatus;
  pageSeconds: number;
  sessionSeconds: number;
};
type Presence = {
  onlineCount: number;
  companionOnlineCount: number;
  accounts: {
    id: string;
    displayName: string;
    status: PresenceStatus;
    lastVisit: string | null;
    companionOnline: boolean;
    lastCompanionSeenAt: string | null;
    browsers?: {
      id: string;
      version: string | null;
      lastSeenAt: string;
      online: boolean;
    }[];
    tabs: Tab[];
  }[];
};
type System = {
  database: boolean;
  redis: boolean;
  workerHeartbeat: string | null;
  schedulerTick: string | null;
  lastJob: string | null;
  counts: Record<string, number> | null;
  oldestQueuedAt: string | null;
  provider: {
    enabled: boolean;
    lastIssue: { errorCode: string; nextActionAt: string } | null;
  };
  diskFreeBytes: number | null;
  backup: {
    attempt: { status: "ok" | "failed"; at: string } | null;
    success: string | null;
    started: string | null;
  } | null;
};

const statuses = { online: "В сети", idle: "Неактивен", offline: "Не в сети" };
const taskStatus: Record<string, string> = {
  QUEUED: "В очереди",
  WAITING: "Ожидают",
  RUNNING: "Выполняются",
  CANCELLING: "Отменяются",
  COMPLETED: "Завершены",
  COMPLETED_WITH_WARNINGS: "Завершены с предупреждениями",
  FAILED: "Ошибки",
  CANCELLED: "Отменены",
  RETRY_SCHEDULED: "Ожидают повтора",
};
const issues: Record<string, string> = {
  PROVIDER_AUTH_OR_BALANCE: "Ошибка доступа или баланса 2Captcha",
  GOOGLE_BLOCKED: "Google заблокировал запрос",
};
const dateLabel = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString("ru-RU") : "—";

function duration(seconds: number) {
  if (seconds < 60) return seconds + " сек.";
  if (seconds < 3600) return Math.floor(seconds / 60) + " мин.";
  return (
    Math.floor(seconds / 3600) +
    " ч " +
    Math.floor((seconds % 3600) / 60) +
    " мин."
  );
}

export function Operations({
  permissions,
  systemAdmin,
  onImported,
}: {
  permissions: string[];
  systemAdmin: boolean;
  onImported(signInAgain: boolean): void;
}) {
  const [policyRevision, setPolicyRevision] = useState(0);
  const [presenceOffset, setPresenceOffset] = useState(0);
  const [connectedOnly, setConnectedOnly] = useState(false);
  const [presence, setPresence] = useState<Presence>();
  const [system, setSystem] = useState<System>();
  const [presenceError, setPresenceError] = useState("");
  const [systemError, setSystemError] = useState("");
  const canPresence = permissions.includes("admin.presence.view");
  const canSystem = permissions.includes("admin.system_monitor.view");
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    function refreshPresence() {
      if (canPresence)
        void api<Presence>("admin/presence", options)
          .then((value) => {
            setPresence(value);
            setPresenceError("");
          })
          .catch((failure) => {
            if (!controller.signal.aborted)
              setPresenceError(messageFor(failure));
          });
    }
    function refreshSystem() {
      if (canSystem)
        void api<System>("admin/system", options)
          .then((value) => {
            setSystem(value);
            setSystemError("");
          })
          .catch((failure) => {
            if (!controller.signal.aborted) setSystemError(messageFor(failure));
          });
    }
    refreshPresence();
    refreshSystem();
    const presenceTimer = canPresence
      ? window.setInterval(refreshPresence, 5000)
      : undefined;
    const systemTimer = canSystem
      ? window.setInterval(refreshSystem, 15000)
      : undefined;
    return () => {
      controller.abort();
      window.clearInterval(presenceTimer);
      window.clearInterval(systemTimer);
    };
  }, [canPresence, canSystem]);

  const shownAccounts = (presence?.accounts ?? []).filter(
    (account) => !connectedOnly || account.companionOnline,
  );
  const offset = Math.min(
    presenceOffset,
    Math.floor(Math.max(0, shownAccounts.length - 1) / pageSize) * pageSize,
  );

  return (
    <main className="catalog stack">
      <h1>Состояние системы</h1>
      {canSystem && (
        <section className="panel stack">
          <h2>Сервисы и резервные копии</h2>
          <ErrorNotice>{systemError}</ErrorNotice>
          {!system && !systemError && <p role="status">Загружаем состояние…</p>}
          {system && (
            <>
              <dl className="field-grid">
                <div>
                  <dt>PostgreSQL</dt>
                  <dd>{system.database ? "Работает" : "Недоступен"}</dd>
                </div>
                <div>
                  <dt>Redis</dt>
                  <dd>{system.redis ? "Работает" : "Недоступен"}</dd>
                </div>
                <div>
                  <dt>Последний сигнал Worker</dt>
                  <dd>
                    {system.workerHeartbeat
                      ? "На связи · " + dateLabel(system.workerHeartbeat)
                      : "Нет свежего сигнала"}
                  </dd>
                </div>
                <div>
                  <dt>Проверка расписаний</dt>
                  <dd>{dateLabel(system.schedulerTick)}</dd>
                </div>
                <div>
                  <dt>Последнее задание Worker</dt>
                  <dd>{dateLabel(system.lastJob)}</dd>
                </div>
                <div>
                  <dt>Самое старое задание в очереди</dt>
                  <dd>{dateLabel(system.oldestQueuedAt)}</dd>
                </div>
                <div>
                  <dt>Сбор через 2Captcha</dt>
                  <dd>{system.provider.enabled ? "Включён" : "Выключен"}</dd>
                </div>
                {system.provider.lastIssue && (
                  <div>
                    <dt>Последняя ошибка провайдера</dt>
                    <dd>
                      {issues[system.provider.lastIssue.errorCode]} ·{" "}
                      {dateLabel(system.provider.lastIssue.nextActionAt)}
                    </dd>
                  </div>
                )}
                <div>
                  <dt>Свободное место в среде Docker</dt>
                  <dd>
                    {system.diskFreeBytes === null
                      ? "—"
                      : (system.diskFreeBytes / 1024 ** 3).toLocaleString(
                          "ru-RU",
                          { maximumFractionDigits: 2 },
                        ) + " ГиБ"}
                  </dd>
                </div>
                <div>
                  <dt>Успешная копия базы</dt>
                  <dd>{dateLabel(system.backup?.success)}</dd>
                </div>
                {system.backup?.started &&
                  (!system.backup.attempt ||
                    Date.parse(system.backup.started) >
                      Date.parse(system.backup.attempt.at)) && (
                    <div>
                      <dt>Копирование начато, завершение пока не записано</dt>
                      <dd>{dateLabel(system.backup.started)}</dd>
                    </div>
                  )}
                {system.backup?.attempt?.status === "failed" && (
                  <div>
                    <dt>Последняя попытка копирования не удалась</dt>
                    <dd>{dateLabel(system.backup.attempt.at)}</dd>
                  </div>
                )}
              </dl>
              {system.counts && (
                <details className="system-detail">
                  <summary>Сводка по статусам заданий</summary>
                  <ul className="record-list">
                    {Object.entries(taskStatus).map(([key, title]) => (
                      <li key={key}>
                        <span>{title}</span>
                        <strong>{system.counts?.[key] ?? 0}</strong>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </section>
      )}
      {canSystem && <SystemJobs />}
      {canSystem && (
        <SystemProcesses
          rssTraffic={<RssTrafficPanel />}
          canManageGoto={permissions.includes("admin.settings.manage")}
        />
      )}
      {canSystem && <SystemResources />}
      {canPresence && (
        <section className="panel stack">
          <h2>Пользователи на сайте и расширение</h2>
          <ErrorNotice>{presenceError}</ErrorNotice>
          {!presence && !presenceError && (
            <p role="status">Загружаем список…</p>
          )}
          {presence && (
            <>
              <div className="actions">
                <span>На сайте — {presence.onlineCount}</span>
                <span>
                  Расширение на связи — {presence.companionOnlineCount}
                </span>
              </div>
              <div className="check-list">
                <label>
                  <input
                    type="checkbox"
                    checked={connectedOnly}
                    onChange={(event) => {
                      setConnectedOnly(event.target.checked);
                      setPresenceOffset(0);
                    }}
                  />
                  Только с расширением на связи
                </label>
              </div>
              {!shownAccounts.length && (
                <p>Пользователей в этом списке пока нет.</p>
              )}
              <ul className="record-list">
                {shownAccounts
                  .slice(offset, offset + pageSize)
                  .map((account) => (
                    <li key={account.id}>
                      <div className="stack compact">
                        <strong>{account.displayName}</strong>
                        <span>
                          На сайте — {statuses[account.status]} · Последний
                          визит — {dateLabel(account.lastVisit)}
                        </span>
                        <span>
                          Расширение —{" "}
                          <strong>
                            {account.companionOnline ? "На связи" : "Нет связи"}
                          </strong>
                          {account.lastCompanionSeenAt && (
                            <>
                              {" "}
                              · Последний сигнал —{" "}
                              {dateLabel(account.lastCompanionSeenAt)}
                            </>
                          )}
                        </span>
                        {account.browsers?.map((browser, index) => (
                          <span key={browser.id}>
                            Браузер {index + 1} ·{" "}
                            {browser.version
                              ? "версия " + browser.version
                              : "версия неизвестна"}{" "}
                            ·{" "}
                            {browser.online
                              ? "на связи"
                              : "последний сигнал " +
                                dateLabel(browser.lastSeenAt)}
                          </span>
                        ))}
                        {account.tabs.map((tab) => (
                          <span key={tab.tabId}>
                            {pages[tab.page]} · {statuses[tab.status]} · в
                            разделе {duration(tab.pageSeconds)} · сеанс открыт{" "}
                            {duration(tab.sessionSeconds)}
                          </span>
                        ))}
                      </div>
                    </li>
                  ))}
              </ul>
              <Pagination
                offset={offset}
                nextOffset={
                  shownAccounts.length > offset + pageSize
                    ? offset + pageSize
                    : null
                }
                onChange={setPresenceOffset}
              />
            </>
          )}
        </section>
      )}
      {systemAdmin && (
        <DataTransfer
          onImported={(signInAgain) => {
            setPolicyRevision((value) => value + 1);
            onImported(signInAgain);
          }}
        />
      )}
      {permissions.includes("admin.report_retention.manage") && (
        <ReportPolicy key={policyRevision} />
      )}
      {permissions.includes("admin.settings.manage") && (
        <GotoSettings key={"goto-" + policyRevision} />
      )}
      {canSystem && <TaskLoad />}
    </main>
  );
}
