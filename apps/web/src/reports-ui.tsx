import { ReportPreview } from "./report-preview-ui";
import { useEffect, useState } from "react";
import { api, messageFor, type Profile, type ProfileDetail } from "./api";
import {
  ProfileMonitoring,
  ReportHistory,
  type LaunchDefaults,
} from "./monitoring-ui";
import { groupProfiles } from "./profile-groups";
import { ErrorNotice } from "./security-ui";

export function ReportsWorkspace({
  initialVersion,
  onTasks,
}: {
  initialVersion?: string;
  onTasks(): void;
}) {
  const [profiles, setProfiles] = useState<Profile[]>();
  const [chosen, setChosen] = useState("");
  const [filter, setFilter] = useState("");
  const [history, setHistory] = useState(false);
  const [version, setVersion] = useState(initialVersion);
  const [launch, setLaunch] = useState<{
    profile: ProfileDetail;
    initial?: LaunchDefaults;
  }>();
  async function prepareLaunch(id: string) {
    try {
      const path = "profiles/" + encodeURIComponent(id);
      const [profile, report] = await Promise.all([
        api<ProfileDetail>(path),
        api<{ content?: LaunchDefaults }>(
          path + "/report-preview?page=1&items=25",
        ).catch(() => undefined),
      ]);
      setLaunch({ profile, initial: report?.content });
      setError("");
    } catch (failure) {
      setError(messageFor(failure));
    }
  }
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<Profile[]>("profiles", { signal: controller.signal })
      .then((items) => {
        if (controller.signal.aborted) return;
        const readable = items.filter(
          (profile) => profile.monitoring.canReadReports,
        );
        setProfiles(readable);
        setChosen(groupProfiles(readable)[0]?.[1][0].id ?? "");
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);
  function clearVersion() {
    setVersion(undefined);
    const url = new URL(location.href);
    url.searchParams.delete("report");
    window.history.replaceState(null, "", url);
  }

  const profile = profiles?.find((item) => item.id === chosen);
  return (
    <>
      <main className="catalog">
        <div className="page-heading">
          <h1>Отчёты</h1>
          <button
            className="outline"
            aria-pressed={history}
            onClick={() => {
              clearVersion();
              setHistory(!history);
            }}
          >
            {history ? "К последним отчётам" : "История всех отчётов"}
          </button>
        </div>
        <ErrorNotice>{error}</ErrorNotice>
        {version && (
          <ReportPreview
            key={version}
            title="Версия отчёта"
            path={"reports/" + version + "/preview"}
            canExport={false}
            onDeleted={() => {
              clearVersion();
              setHistory(true);
            }}
          />
        )}
        {!history && !version && (
          <div className="catalog-grid reports-workspace">
            <aside className="profile-menu" aria-label="Профили по группам">
              <label>
                Поиск профиля
                <input
                  type="search"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </label>
              {!profiles && !error && <p role="status">Загружаем профили…</p>}
              {profiles?.length === 0 && <p>Нет доступных профилей.</p>}
              {groupProfiles(
                (profiles ?? []).filter((item) =>
                  (item.name + " " + (item.profileGroup ?? ""))
                    .toLocaleLowerCase("ru")
                    .includes(filter.trim().toLocaleLowerCase("ru")),
                ),
              ).map(([group, entries]) => (
                <section key={group}>
                  <h2>{group || "Без группы"}</h2>
                  <ul>
                    {entries.map((item) => (
                      <li key={item.id}>
                        <button
                          className="profile-button"
                          aria-pressed={chosen === item.id}
                          onClick={() => setChosen(item.id)}
                        >
                          {item.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </aside>
            {profile && (
              <div className="stack">
                {(profile.monitoring.canGenerate ||
                  profile.monitoring.canQuickSearch) && (
                  <button
                    type="button"
                    className="outline"
                    onClick={() => void prepareLaunch(profile.id)}
                  >
                    Настроить свой запуск
                  </button>
                )}
                {launch?.profile.id === profile.id && (
                  <ProfileMonitoring
                    key={profile.id + "." + launch.profile.revision}
                    profile={launch.profile}
                    initial={launch.initial}
                    generationOnly
                    onTasks={onTasks}
                  />
                )}
                <ReportPreview
                  key={profile.id}
                  title={profile.name}
                  path={
                    "profiles/" +
                    encodeURIComponent(profile.id) +
                    "/report-preview"
                  }
                  canExport={profile.monitoring.canExport}
                />
              </div>
            )}
          </div>
        )}
      </main>
      {history && <ReportHistory />}
    </>
  );
}
