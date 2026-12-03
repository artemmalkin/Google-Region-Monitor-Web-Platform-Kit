import { useEffect, useState } from "react";
import { api, messageFor } from "./api";
import { ErrorNotice, dateLabel } from "./security-ui";

type Point = { at: string; running: number | null; queued: number | null };

export function TaskLoad() {
  const [series, setSeries] = useState("platform");
  const [range, setRange] = useState("day");
  const [points, setPoints] = useState<Point[]>();
  const [index, setIndex] = useState<number>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    function refresh() {
      void api<Point[]>(
        "admin/system/load?range=" + range + "&series=" + series,
        {
          signal: controller.signal,
        },
      )
        .then((data) => {
          if (!controller.signal.aborted) {
            setPoints(data);
            setError("");
          }
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setError(messageFor(failure));
        });
    }
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [range, series]);
  const chosen = index ?? (points?.length ?? 1) - 1;
  const point = points?.[chosen];
  const peak = Math.max(
    0,
    ...(points ?? []).map((item) => (item.running ?? 0) + (item.queued ?? 0)),
  );
  const max = Math.max(1, peak);
  return (
    <section className="panel stack">
      <h2>Нагрузка по заданиям</h2>
      <div className="field-grid">
        <label>
          Период графика
          <select
            value={range}
            onChange={(event) => {
              setIndex(undefined);
              setPoints(undefined);
              setRange(event.target.value);
            }}
          >
            <option value="day">Последние 24 часа · каждые 15 минут</option>
            <option value="hour">Последний час · каждую минуту</option>
          </select>
        </label>
        <label>
          Что показать
          <select
            value={series}
            onChange={(event) => {
              setIndex(undefined);
              setPoints(undefined);
              setSeries(event.target.value);
            }}
          >
            <option value="platform">Задания платформы</option>
            <option value="provider">Операции 2Captcha</option>
          </select>
        </label>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {!points && !error && <p role="status">Загружаем график…</p>}
      {points && !points.some((row) => row.running !== null) && (
        <p>Замеров за этот период пока нет.</p>
      )}
      {Boolean(points?.length) && points && (
        <>
          <div className="task-chart-key">
            <span>В очереди</span>
            <span>Выполняются</span>
            <small>Пик на графике {peak}</small>
          </div>
          <div className="task-chart" aria-hidden="true">
            {points.map((row, i) => (
              <div
                className={
                  chosen === i ? "chart-column selected" : "chart-column"
                }
                key={row.at}
                title={
                  dateLabel(row.at) +
                  " · в очереди " +
                  (row.queued ?? "—") +
                  " · выполняются " +
                  (row.running ?? "—")
                }
                onClick={() => setIndex(i)}
              >
                <i
                  className="chart-running"
                  style={{ height: ((row.running ?? 0) / max) * 100 + "%" }}
                />
                <i
                  className="chart-queued"
                  style={{ height: ((row.queued ?? 0) / max) * 100 + "%" }}
                />
              </div>
            ))}
          </div>
          <div className="chart-dates">
            <small>{dateLabel(points[0]?.at ?? "")}</small>
            <small>{dateLabel(points.at(-1)?.at ?? "")}</small>
          </div>
          <label>
            Момент времени
            <input
              type="range"
              min={0}
              max={Math.max(0, points.length - 1)}
              value={chosen}
              aria-valuetext={point && dateLabel(point.at)}
              onChange={(event) => setIndex(Number(event.target.value))}
            />
          </label>
          {point && (
            <output>
              {dateLabel(point.at)} · В очереди {point.queued ?? "—"} ·
              Выполняются {point.running ?? "—"}
            </output>
          )}
        </>
      )}
    </section>
  );
}
