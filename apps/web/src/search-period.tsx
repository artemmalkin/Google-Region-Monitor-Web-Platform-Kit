import { useState } from "react";
import {
  yesterdayTodayPeriod,
  yesterdayTodayRange,
  type SearchDateRange,
} from "../../../packages/core/src/search-url";

const periods = {
  hour: "За час",
  day: "За 24 часа",
  week: "За неделю",
  month: "За месяц",
  year: "За год",
  all: "За всё время",
  custom: "Выбрать даты",
};

export function periodLabel(period?: string, dates?: SearchDateRange) {
  if (period === "custom" && dates) {
    const display = (value: string) => value.split("-").reverse().join(".");
    return display(dates.from) + " — " + display(dates.to);
  }
  return periods[period as keyof typeof periods] ?? "";
}

export function readPeriod(fields: FormData) {
  const period = String(fields.get("period") ?? "day");
  return {
    period,
    ...(period === "custom" && {
      dateRange: {
        from: String(fields.get("dateFrom") ?? ""),
        to: String(fields.get("dateTo") ?? ""),
      },
    }),
  };
}

export function SearchPeriod({
  value = "day",
  dates,
  scheduled = false,
  timeZone,
  onValue,
}: {
  value?: string;
  dates?: SearchDateRange;
  scheduled?: boolean;
  timeZone?: string;
  onValue?(value: { period: string; dateRange?: SearchDateRange }): void;
}) {
  const [period, setPeriod] = useState(value);
  const [range, setRange] = useState(
    () =>
      dates ??
      (value === "custom"
        ? yesterdayTodayRange(new Date(), timeZone)
        : undefined),
  );

  function choosePeriod(next: string) {
    const dateRange =
      next === "custom"
        ? (range ?? yesterdayTodayRange(new Date(), timeZone))
        : undefined;
    setPeriod(next);
    if (dateRange) setRange(dateRange);
    onValue?.({ period: next, dateRange });
  }

  function changeDate(field: keyof SearchDateRange, date: string) {
    if (!range) return;
    const dateRange = { ...range, [field]: date };
    setRange(dateRange);
    onValue?.({ period, dateRange });
  }
  return (
    <div className="search-period stack compact">
      <label>
        Период поиска
        <select
          name="period"
          aria-label="Период поиска"
          value={period}
          onChange={(event) => choosePeriod(event.target.value)}
        >
          {Object.entries(periods).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
          {scheduled && (
            <option value={yesterdayTodayPeriod}>
              Вчера — сегодня (при каждом запуске)
            </option>
          )}
        </select>
      </label>
      {scheduled && period === yesterdayTodayPeriod && (
        <small className="muted">
          Даты вычисляются при запуске по часовому поясу расписания.
        </small>
      )}
      {period === "custom" && range && (
        <div className="field-grid search-dates">
          <label>
            Дата начала
            <input
              name="dateFrom"
              type="date"
              required
              value={range.from}
              max={range.to || undefined}
              onChange={(event) => changeDate("from", event.target.value)}
            />
          </label>
          <label>
            Дата окончания
            <input
              name="dateTo"
              type="date"
              required
              value={range.to}
              min={range.from || undefined}
              onChange={(event) => changeDate("to", event.target.value)}
            />
          </label>
        </div>
      )}
    </div>
  );
}
