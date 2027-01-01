import type { GoogleSearchSettings } from "../../../packages/core/src/search-url";
import { useEffect, useState, type ReactNode } from "react";
import { api, messageFor, type Profile, type ProfileDetail } from "./api";
import {
  launchForProfile,
  ProfileMonitoring,
  type LaunchDefaults,
} from "./monitoring-ui";
import { MyRequests } from "./my-requests-ui";
import { ProfileCreate, ProfileEditor } from "./profile-editor";
import { groupProfiles } from "./profile-groups";
import { ProfileSheet } from "./profile-sheet";
import { ReportPreview } from "./report-preview-ui";
import { dateLabel, ErrorNotice } from "./security-ui";
import { useSessionSelection } from "./session-selection";

export type ReportsSection =
  "profile" | "daily" | "tasks" | "history" | "people";
type Latest = {
  id: string;
  generatedAt: string;
  status: string;
  taskType?: string;
  summary?: { links?: number };
  launch?: LaunchDefaults;
};

export function ReportsWorkspace({
  initialVersion,
  accountId,
  onCloseReport,
  canProfiles,
  canCreate,
  selected,
  onSelect,
  section,
  sectionContent,
  onProfiles,
  onDaily,
}: {
  initialVersion?: string;
  accountId: string;
  onCloseReport(): void;
  canProfiles: boolean;
  canCreate: boolean;
  selected: string;
  onSelect(id: string): void;
  section: ReportsSection;
  sectionContent?: ReactNode;
  onProfiles(): void;
  onDaily?(): void;
}) {
  const [profiles, setProfiles] = useState<Profile[]>();
  const [filter, setFilter] = useState("");
  const [closedGroups, setClosedGroups] = useState(new Set<string>());
  const [mobileOpen, setMobileOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const version = initialVersion;
  const [error, setError] = useState("");

  useEffect(() => {
    if (!canProfiles) return;
    const controller = new AbortController();
    void api<Profile[]>("profiles", { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted) setProfiles(items);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [canProfiles]);

  function clearVersion() {
    onCloseReport();
    const url = new URL(location.href);
    if (url.searchParams.has("report")) {
      url.searchParams.delete("report");
      window.history.replaceState(window.history.state, "", url);
    }
  }

  function selectProfile(id: string) {
    clearVersion();
    setCreating(false);
    setMobileOpen(false);
    onSelect(id);
    onProfiles();
    window.scrollTo(0, 0);
  }

  function updateProfile(updated: Profile) {
    setProfiles((previous) =>
      [
        ...(previous ?? []).filter((item) => item.id !== updated.id),
        updated,
      ].sort((a, b) => a.name.localeCompare(b.name, "ru")),
    );
    selectProfile(updated.id);
  }

  function removeProfile(id: string) {
    setProfiles((previous) => previous?.filter((item) => item.id !== id));
    selectProfile("");
  }

  const profile =
    profiles?.find((item) => item.id === selected) ??
    groupProfiles(profiles ?? [])[0]?.[1][0];
  const query = filter.trim().toLocaleLowerCase("ru");
  const groups = groupProfiles(
    (profiles ?? []).filter((item) =>
      [item.name, item.id, item.profileGroup ?? ""]
        .join(" ")
        .toLocaleLowerCase("ru")
        .includes(query),
    ),
  );

  return (
    <div className={"report-desk" + (canProfiles ? "" : " report-desk-single")}>
      {canProfiles && (
        <>
          <button
            type="button"
            className="outline report-mobile-trigger"
            aria-expanded={mobileOpen}
            aria-controls="report-profiles"
            onClick={() => setMobileOpen(!mobileOpen)}
          >
            {mobileOpen ? "Свернуть профили" : "Выбрать профиль"}
          </button>
          <aside
            id="report-profiles"
            className="report-sidebar"
            data-mobile-open={mobileOpen}
            aria-label="Профили по группам"
          >
            <div className="report-sidebar-title">
              <h2>Профили</h2>
              {profiles && <span className="muted">{profiles.length}</span>}
            </div>
            <label>
              <span className="sr-only">Поиск профиля</span>
              <input
                type="search"
                placeholder="Найти профиль"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <div className="report-sidebar-list">
              {!profiles && !error && <p role="status">Загружаем профили…</p>}
              {profiles && !groups.length && (
                <p>
                  {query
                    ? "Профили не найдены."
                    : "Доступных профилей пока нет."}
                </p>
              )}
              {groups.map(([group, entries]) => {
                const open = Boolean(query) || !closedGroups.has(group);
                return (
                  <section key={group} className="report-profile-group">
                    <h3>
                      <button
                        className="secondary"
                        aria-expanded={open}
                        aria-disabled={Boolean(query)}
                        onClick={() => {
                          if (query) return;
                          setClosedGroups((previous) => {
                            const next = new Set(previous);
                            if (next.has(group)) next.delete(group);
                            else next.add(group);
                            return next;
                          });
                        }}
                      >
                        <span className="report-chevron" aria-hidden="true" />
                        {group || "Без группы"}
                        <span className="muted">{entries.length}</span>
                      </button>
                    </h3>
                    {open && (
                      <ul>
                        {entries.map((item) => (
                          <li key={item.id}>
                            <button
                              className="secondary"
                              aria-current={
                                section === "profile" &&
                                !version &&
                                !creating &&
                                profile?.id === item.id
                                  ? "true"
                                  : undefined
                              }
                              onClick={() => selectProfile(item.id)}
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
                    )}
                  </section>
                );
              })}
            </div>
            <div className="report-sidebar-actions">
              {canCreate && (
                <button
                  className="outline"
                  onClick={() => {
                    clearVersion();
                    setMobileOpen(false);
                    setCreating(true);
                    onProfiles();
                  }}
                >
                  Новый личный профиль
                </button>
              )}
              {onDaily && (
                <button
                  className="secondary"
                  aria-current={section === "daily" ? "page" : undefined}
                  onClick={() => {
                    setMobileOpen(false);
                    onDaily();
                  }}
                >
                  Ежедневные DOCX
                </button>
              )}
            </div>
          </aside>
        </>
      )}
      <div className="report-desk-content">
        <ErrorNotice>{error}</ErrorNotice>
        {section !== "profile" ? (
          sectionContent
        ) : (
          <main className="report-inner">
            {version ? (
              <>
                <button className="outline" onClick={clearVersion}>
                  К профилям
                </button>
                <ReportPreview
                  key={version}
                  title="Отчёт"
                  path={"reports/" + encodeURIComponent(version) + "/preview"}
                  canExport={false}
                  onDeleted={clearVersion}
                />
              </>
            ) : creating ? (
              <ProfileCreate
                onCreated={updateProfile}
                onCancel={() => setCreating(false)}
              />
            ) : profile ? (
              <ProfileWorkspace
                accountId={accountId}
                key={profile.id}
                profile={profile}
                onChanged={updateProfile}
                onDeleted={() => removeProfile(profile.id)}
              />
            ) : (
              profiles && <h1>Отчёты</h1>
            )}
          </main>
        )}
      </div>
    </div>
  );
}

function ProfileWorkspace({
  accountId,
  profile,
  onChanged,
  onDeleted,
}: {
  profile: Profile;
  accountId: string;
  onChanged(profile: Profile): void;
  onDeleted(): void;
}) {
  const [loadedDetail, setDetail] = useState<ProfileDetail>();
  const detail =
    loadedDetail?.revision === profile.revision &&
    loadedDetail.visibility === profile.visibility &&
    loadedDetail.isActive === profile.isActive
      ? loadedDetail
      : undefined;
  const [latest, setLatest] = useState<Latest | null>();
  const [version, setVersion] = useState<{ id: string; personal: boolean }>();
  const [savedView, setView] = useSessionSelection<"overview" | "requests">(
    accountId + ".profileView." + profile.id,
    "overview",
    ["overview", "requests"],
  );
  const view = profile.monitoring.canReadReports ? savedView : "overview";
  const [editing, setEditing] = useState(false);
  const [personalSearch, setPersonalSearch] = useState<GoogleSearchSettings>();
  const [sharedSearch, setSharedSearch] = useState<GoogleSearchSettings>();
  const [publishing, setPublishing] = useState<"refresh" | "supplement">();
  const [error, setError] = useState("");
  const [latestError, setLatestError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const path = "profiles/" + encodeURIComponent(profile.id);

  useEffect(() => {
    const controller = new AbortController();
    void api<ProfileDetail>(path, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setDetail(value);
          setError("");
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [path, profile.revision, refresh]);

  useEffect(() => {
    if (!profile.monitoring.canReadReports || profile.visibility !== "SHARED")
      return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const value = await api<{ latest: Latest | null }>(
          path + "/report?offset=0&includePartial=1",
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setLatest(value.latest);
          setLatestError("");
        }
      } catch (failure) {
        if (!controller.signal.aborted) setLatestError(messageFor(failure));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, 15_000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [
    path,
    profile.revision,
    profile.monitoring.canReadReports,
    profile.visibility,
    refresh,
  ]);

  function changeView(next: "overview" | "requests") {
    setVersion(undefined);
    setView(next);
    setEditing(false);
    window.scrollTo(0, 0);
  }

  function openReport(id: string, personal: boolean) {
    setVersion({ id, personal });
    window.scrollTo(0, 0);
  }

  const launch = launchForProfile(latest?.launch, profile.revision);
  const search = (publishing ? sharedSearch : personalSearch) ?? {
    ...detail?.config,
    ...launch?.options,
    mode: launch?.mode,
    period: launch?.period ?? "day",
    dateRange: launch?.dateRange,
  };
  const panel = detail?.monitoring;
  const hasSource = panel?.modes.some(
    (mode) => mode === "2captcha_scrape" || panel.searchTypes.length > 0,
  );
  const shared =
    profile.visibility === "SHARED" && profile.monitoring.canReadReports;
  const canPublish = hasSource && panel?.canGenerate && panel.canForceRefresh;
  function togglePublishing(mode: "refresh" | "supplement") {
    setSharedSearch(undefined);
    setPublishing((current) => (current === mode ? undefined : mode));
  }
  return (
    <>
      <div className="report-breadcrumb">
        Отчёты <span aria-hidden="true">/</span>{" "}
        {profile.profileGroup || "Без группы"}
      </div>
      <div className="report-profile-heading">
        {detail?.config.region && /^[a-z]{2}$/i.test(detail.config.region) && (
          <span className="report-region-code" aria-hidden="true">
            {detail.config.region.toUpperCase()}
          </span>
        )}
        <h1>{profile.name}</h1>
      </div>
      <nav
        className="report-profile-tabs"
        aria-label={"Разделы профиля " + profile.name}
      >
        <button
          className="secondary"
          aria-pressed={view === "overview"}
          onClick={() => changeView("overview")}
        >
          Обзор профиля
        </button>
        {profile.monitoring.canReadReports && (
          <button
            className="secondary"
            aria-pressed={view === "requests"}
            onClick={() => changeView("requests")}
          >
            Мои запросы
          </button>
        )}
      </nav>
      <ErrorNotice>{error}</ErrorNotice>
      {editing && detail?.canEdit ? (
        <ProfileEditor
          key={detail.revision}
          profile={detail}
          search={search}
          onDeleted={onDeleted}
          onCancel={() => {
            setEditing(false);
            window.scrollTo(0, 0);
          }}
          onChanged={(updated) => {
            onChanged(updated);
            setEditing(false);
            setSharedSearch(undefined);
            setPersonalSearch(undefined);
            setRefresh((previous) => previous + 1);
          }}
        />
      ) : version ? (
        <>
          <button className="outline" onClick={() => setVersion(undefined)}>
            {version.personal ? "К моим запросам" : "К настройкам профиля"}
          </button>
          <ReportPreview
            key={version.id}
            title={version.personal ? "Личный отчёт" : "Общий отчёт"}
            path={"reports/" + version.id + "/preview"}
            canExport={profile.monitoring.canExport}
            onDeleted={() => {
              setVersion(undefined);
              setRefresh((previous) => previous + 1);
            }}
          />
        </>
      ) : view === "requests" ? (
        <MyRequests
          profileId={profile.id}
          onOpen={(id) => openReport(id, true)}
          onOverview={() => changeView("overview")}
        />
      ) : (
        <div className="report-overview">
          <div className="report-overview-actions stack">
            {shared && (
              <section className="panel stack report-latest">
                <div className="report-latest-heading">
                  <h2>Последний общий отчёт</h2>
                  {latest && (
                    <span
                      className="request-state"
                      data-ready={latest.status === "SUCCESS"}
                    >
                      {latest.status === "PARTIAL"
                        ? "Частичный результат"
                        : "Готов"}
                    </span>
                  )}
                </div>
                <ErrorNotice>{latestError}</ErrorNotice>
                {latest === undefined && !latestError && (
                  <p role="status">Проверяем отчёты…</p>
                )}
                {latest === null && <p>Общий отчёт ещё не сформирован.</p>}
                {latest && (
                  <>
                    <p className="muted">
                      Сформирован {dateLabel(latest.generatedAt)}
                    </p>
                    <p className="report-latest-meta">
                      {latest.taskType === "SCHEDULED_REPORT"
                        ? "По расписанию"
                        : "Запущен вручную"}
                      {latest.summary?.links !== undefined &&
                        " · Найдено ссылок: " + latest.summary.links}
                    </p>
                  </>
                )}
                <div className="actions">
                  {latest && (
                    <button onClick={() => openReport(latest.id, false)}>
                      Открыть отчёт
                    </button>
                  )}
                  {canPublish && (
                    <>
                      <button
                        className="outline"
                        aria-expanded={publishing === "refresh"}
                        disabled={latest === undefined && !latestError}
                        onClick={() => togglePublishing("refresh")}
                      >
                        {publishing === "refresh"
                          ? "Закрыть форму обновления"
                          : "Обновить общий отчёт"}
                      </button>
                      <button
                        className="outline"
                        aria-expanded={publishing === "supplement"}
                        disabled={!latest}
                        onClick={() => togglePublishing("supplement")}
                      >
                        {publishing === "supplement"
                          ? "Закрыть форму дополнения"
                          : "Дополнить общий отчёт"}
                      </button>
                    </>
                  )}
                </div>
              </section>
            )}
            {detail &&
              canPublish &&
              publishing &&
              (publishing !== "supplement" || latest) && (
                <ProfileMonitoring
                  key={detail.revision + "-" + publishing}
                  profile={detail}
                  initial={launch}
                  onSearchChange={setSharedSearch}
                  supplemental={publishing === "supplement"}
                  shared
                />
              )}
            {detail &&
              panel?.canReadReports &&
              (panel.canGenerate || panel.canQuickSearch) &&
              /^[A-Z]{2}$/i.test(detail.config.region?.trim() ?? "") && (
                <ProfileMonitoring
                  key={detail.revision + "-internal"}
                  profile={detail}
                  internal
                  onSubmitted={() => changeView("requests")}
                />
              )}
            {detail &&
              hasSource &&
              (panel?.canGenerate || panel?.canQuickSearch) &&
              (detail.visibility !== "SHARED" ||
                !panel.canReadReports ||
                latest !== undefined ||
                latestError) && (
                <ProfileMonitoring
                  key={detail.revision + "-personal"}
                  profile={detail}
                  initial={detail.visibility === "SHARED" ? launch : undefined}
                  onSearchChange={setPersonalSearch}
                  onSubmitted={
                    panel.canReadReports
                      ? () => changeView("requests")
                      : undefined
                  }
                />
              )}
          </div>
          <div className="report-overview-settings stack">
            {detail ? (
              <>
                <ProfileSheet profile={detail} search={search} />
                {detail.canEdit && (
                  <button
                    className="outline"
                    onClick={() => {
                      setEditing(true);
                      window.scrollTo(0, 0);
                    }}
                  >
                    Изменить настройки профиля
                  </button>
                )}
              </>
            ) : (
              !error && <p role="status">Загружаем настройки профиля…</p>
            )}
          </div>
        </div>
      )}
    </>
  );
}
