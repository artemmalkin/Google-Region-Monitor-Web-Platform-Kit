export const week = [
  ["1", "Пн", "Понедельник"],
  ["2", "Вт", "Вторник"],
  ["3", "Ср", "Среда"],
  ["4", "Чт", "Четверг"],
  ["5", "Пт", "Пятница"],
  ["6", "Сб", "Суббота"],
  ["0", "Вс", "Воскресенье"],
] as const;

export type Rhythm = "daily" | "weekdays" | "days" | "interval" | "advanced";

export function readRhythm(rule?: {
  kind: string;
  cron: string | null;
  intervalMins: number | null;
}): {
  rhythm: Rhythm;
  time: string;
  days: string[];
  interval: number;
  unit: number;
} {
  const result = {
    rhythm: "daily" as Rhythm,
    time: "09:00",
    days: ["1", "2", "3", "4", "5"],
    interval: 1,
    unit: 60,
  };
  if (!rule) return result;
  if (rule.kind === "INTERVAL") {
    const mins = rule.intervalMins ?? 60;
    const unit = mins % 1440 === 0 ? 1440 : mins % 60 === 0 ? 60 : 1;
    return { ...result, rhythm: "interval", interval: mins / unit, unit };
  }
  const [minute, hour, day, month, weekday, ...rest] = (rule.cron ?? "")
    .trim()
    .split(/\s+/);
  if (
    rest.length ||
    day !== "*" ||
    month !== "*" ||
    !/^\d{1,2}$/.test(minute) ||
    !/^\d{1,2}$/.test(hour) ||
    +minute > 59 ||
    +hour > 23
  ) {
    return { ...result, rhythm: "advanced" };
  }
  const time = [hour, minute].map((value) => value.padStart(2, "0")).join(":");
  if (weekday === "*") return { ...result, time };
  if (weekday === "1-5" || weekday === "1,2,3,4,5")
    return { ...result, rhythm: "weekdays", time };
  if (/^[0-7](?:,[0-7])*$/.test(weekday)) {
    const days = new Set(weekday.replaceAll("7", "0").split(","));
    return {
      ...result,
      rhythm: "days",
      time,
      days: week.map(([id]) => id).filter((id) => days.has(id)),
    };
  }
  return { ...result, rhythm: "advanced" };
}

export function dailyCron(
  rhythm: "daily" | "weekdays" | "days",
  time: string,
  days: string[],
) {
  const [hour, minute] = time.split(":").map(Number);
  const weekday =
    rhythm === "daily" ? "*" : rhythm === "weekdays" ? "1-5" : days.join(",");
  return `${minute} ${hour} * * ${weekday}`;
}
