import type { SearchDateRange } from "../../../packages/core/src/search-url";
import { periodLabel } from "./search-period";
import { useEffect, useState } from "react";
import { api, messageFor, write } from "./api";
import { taskLabels } from "./monitoring-ui";
import { Pagination, pageSize, type Page } from "./pagination";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

type Request = {
  id: string;
  type?: string;
  status: string;
  keyword?: string;
  period?: string;
  dateRange?: SearchDateRange;
  createdAt: string;
  canCancel: boolean;
  reportVersion: { id: string; status: string } | null;
};

const cancellable = ["QUEUED", "WAITING", "RUNNING", "RETRY_SCHEDULED"];

export function MyRequests({
  profileId,
  onOpen,
  onOverview,
}: {
  profileId: string;
  onOpen(id: string): void;
  onOverview(): void;
}) {
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<Page<Request>>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const action = useAction();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const page = await api<Page<Request>>(
          "profiles/" +
            encodeURIComponent(profileId) +
            "/my-requests?offset=" +
            offset,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (!page.items.length && offset > 0) {
          setOffset(Math.max(0, offset - pageSize));
          return;
        }
        setData(page);
        setError("");
      } catch (failure) {
        if (!controller.signal.aborted) setError(messageFor(failure));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, 4000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [profileId, offset, refresh]);

  return (
    <section className="panel stack">
      <div className="page-heading">
        <h2>Мои запросы</h2>
        <button className="outline" type="button" onClick={onOverview}>
          Новый запрос
        </button>
      </div>
      <ErrorNotice>{error || action.error}</ErrorNotice>
      {!data && !error && <p role="status">Загружаем запросы…</p>}
      {data?.items.length === 0 && (
        <p>В этом профиле пока нет личных запросов.</p>
      )}
      <ul className="record-list personal-request-list">
        {data?.items.map((entry) => {
          const version = entry.reportVersion;
          return (
            <li key={entry.id}>
              <div className="stack compact">
                <strong>
                  {entry.type === "INTERNAL_REPORT"
                    ? "Внутренний отчёт" +
                      (entry.keyword ? " · " + entry.keyword : "")
                    : entry.keyword || "Отчёт по запросам профиля"}
                </strong>
                <span className="muted">
                  {dateLabel(entry.createdAt)}
                  {periodLabel(entry.period, entry.dateRange) &&
                    " · " + periodLabel(entry.period, entry.dateRange)}
                </span>
              </div>
              <div className="actions">
                <span
                  className="request-state"
                  data-ready={Boolean(version && version.status !== "FAILED")}
                >
                  {taskLabels[entry.status] ?? entry.status}
                </span>
                {version && version.status !== "FAILED" && (
                  <button
                    className="outline"
                    type="button"
                    onClick={() => onOpen(version.id)}
                  >
                    Открыть отчёт
                  </button>
                )}
                {version && (
                  <button
                    className="outline"
                    type="button"
                    disabled={action.busy}
                    onClick={() => {
                      if (!window.confirm("Удалить личный отчёт?")) return;
                      void action.run(async () => {
                        await api("reports/" + version.id, {
                          method: "DELETE",
                        });
                        setRefresh((value) => value + 1);
                      });
                    }}
                  >
                    Удалить отчёт
                  </button>
                )}
                {entry.canCancel && cancellable.includes(entry.status) && (
                  <button
                    className="outline"
                    type="button"
                    disabled={action.busy}
                    onClick={() => {
                      if (!window.confirm("Отменить этот запрос?")) return;
                      void action.run(async () => {
                        await write("tasks/" + entry.id + "/cancel", "POST");
                        setRefresh((value) => value + 1);
                      });
                    }}
                  >
                    Отменить запрос
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <Pagination
        offset={offset}
        nextOffset={data?.nextOffset ?? null}
        onChange={(next) => {
          setData(undefined);
          setOffset(next);
        }}
      />
    </section>
  );
}
