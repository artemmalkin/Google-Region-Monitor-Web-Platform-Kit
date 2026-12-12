import { useState } from "react";
import type { SearchDateRange } from "../../../packages/core/src/search-url";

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
}: {
  value?: string;
  dates?: SearchDateRange;
}) {
  const [period, setPeriod] = useState(value);
  const [from, setFrom] = useState(dates?.from ?? "");
  const [to, setTo] = useState(dates?.to ?? "");
  return (
    <div className="search-period stack compact">
      <label>
        Период поиска
        <select
          name="period"
          aria-label="Период поиска"
          value={period}
          onChange={(event) => setPeriod(event.target.value)}
        >
          {Object.entries(periods).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {period === "custom" && (
        <div className="field-grid search-dates">
          <label>
            Дата начала
            <input
              name="dateFrom"
              type="date"
              required
              value={from}
              max={to || undefined}
              onChange={(event) => setFrom(event.target.value)}
            />
          </label>
          <label>
            Дата окончания
            <input
              name="dateTo"
              type="date"
              required
              value={to}
              min={from || undefined}
              onChange={(event) => setTo(event.target.value)}
            />
          </label>
        </div>
      )}
    </div>
  );
}
