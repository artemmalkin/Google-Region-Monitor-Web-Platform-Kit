import { ReportPreview } from "./report-preview-ui";
import { useEffect, useState } from "react";
import { api, messageFor, type Profile } from "./api";
import { ReportHistory } from "./monitoring-ui";
import { groupProfiles } from "./profile-groups";
import { ErrorNotice } from "./security-ui";

export function ReportsWorkspace() {
  const [profiles, setProfiles] = useState<Profile[]>();
  const [chosen, setChosen] = useState("");
  const [history, setHistory] = useState(false);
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
  const profile = profiles?.find((item) => item.id === chosen);
  return (
    <>
      <main className="catalog">
        <div className="page-heading">
          <h1>Отчёты</h1>
          <button
            className="outline"
            aria-pressed={history}
            onClick={() => setHistory(!history)}
          >
            {history ? "К последним отчётам" : "История всех отчётов"}
          </button>
        </div>
        <ErrorNotice>{error}</ErrorNotice>
        {!history && (
          <div className="catalog-grid reports-workspace">
            <aside className="profile-menu" aria-label="Профили по группам">
              {!profiles && !error && <p role="status">Загружаем профили…</p>}
              {profiles?.length === 0 && <p>Нет доступных профилей.</p>}
              {groupProfiles(profiles ?? []).map(([group, entries]) => (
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
            )}
          </div>
        )}
      </main>
      {history && <ReportHistory />}
    </>
  );
}
