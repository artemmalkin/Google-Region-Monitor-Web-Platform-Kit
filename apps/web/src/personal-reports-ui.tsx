import { useEffect, useState } from "react";
import { api, messageFor } from "./api";
import { ReportHistory } from "./monitoring-ui";
import { ErrorNotice } from "./security-ui";

type Owners = {
  allowed: boolean;
  owners: { id: string; displayName: string; email: string }[];
};

export function PersonalReports({
  browseUsers = false,
}: {
  browseUsers?: boolean;
}) {
  const [directory, setDirectory] = useState<Owners>();
  const [browse, setBrowse] = useState(browseUsers);
  const [owner, setOwner] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<Owners>("reports/owners", { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setDirectory(result);
          setOwner(result.owners[0]?.id ?? "");
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);
  return (
    <>
      <main className="catalog">
        <h1>{browse ? "Отчёты пользователей" : "Все мои отчёты"}</h1>
        <ErrorNotice>{error}</ErrorNotice>
        {directory?.allowed && (
          <section className="actions report-owner-picker">
            <button
              type="button"
              className="outline"
              aria-pressed={browse}
              onClick={() => setBrowse(!browse)}
            >
              {browse ? "Вернуться к моим отчётам" : "Отчёты пользователей"}
            </button>
            {browse &&
              (directory.owners.length ? (
                <label>
                  Пользователь
                  <select
                    value={owner}
                    onChange={(event) => setOwner(event.target.value)}
                  >
                    {directory.owners.map((item) => (
                      <option value={item.id} key={item.id}>
                        {item.displayName} · {item.email}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>Личных отчётов пока нет.</p>
              ))}
          </section>
        )}
      </main>
      {!browse ? (
        <ReportHistory key="own" scope="own" />
      ) : (
        owner && <ReportHistory key={owner} scope="user" owner={owner} />
      )}
    </>
  );
}
