import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import {
  defaultGeneration,
  generationInput,
  normalizedOptions,
  searchPeriods,
  validSearchPeriod,
} from "./generation";
import { yesterdayTodayPeriod, yesterdayTodayRange } from "./search-url";

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const date = z.iso.datetime({ offset: true });
const windows = z.object({ start: clock, end: clock });
export const scheduleOptions = generationInput
  .extend({
    period: z.enum([...searchPeriods, yesterdayTodayPeriod]).default("day"),
  })
  .refine(validSearchPeriod, { path: ["dateRange"] });

export function scheduledGenerationOptions(
  options: z.infer<typeof scheduleOptions>,
  now: Date,
  timeZone: string,
) {
  const { period, ...rest } = options;
  return normalizedOptions(
    period === yesterdayTodayPeriod
      ? {
          ...rest,
          period: "custom",
          dateRange: yesterdayTodayRange(now, timeZone),
        }
      : { ...rest, period },
  );
}

const scheduleFields = {
  policy: z.enum(["CUSTOM", "DISABLED", "INHERIT"]),
  timezone: z.string().min(1).max(100).default("Europe/Amsterdam"),
  window: windows.nullable().default(null),
  activeFrom: date.nullable().default(null),
  activeUntil: date.nullable().default(null),
  options: scheduleOptions.default(defaultGeneration),
};

function cronValid(value: string) {
  try {
    if (value.trim().split(/\s+/).length !== 5) return false;
    CronExpressionParser.parse("0 " + value.trim());
    return true;
  } catch {
    return false;
  }
}

export const scheduleBody = z
  .discriminatedUnion("kind", [
    z.strictObject({
      ...scheduleFields,
      kind: z.literal("INTERVAL"),
      intervalMins: z.number().int().min(1).max(43200),
    }),
    z.strictObject({
      ...scheduleFields,
      kind: z.literal("CRON"),
      cron: z.string().min(1).max(150).refine(cronValid),
    }),
  ])
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value.timezone });
      return (
        !/^[+-]/.test(value.timezone) &&
        (!value.window || value.window.start !== value.window.end) &&
        (!value.activeFrom ||
          !value.activeUntil ||
          Date.parse(value.activeFrom) < Date.parse(value.activeUntil)) &&
        !value.options.forceRefresh
      );
    } catch {
      return false;
    }
  });

export type ScheduleRule = {
  kind: "CRON" | "INTERVAL";
  cron: string | null;
  intervalMins: number | null;
  timezone: string;
  windowStart: string | null;
  windowEnd: string | null;
  activeFrom: Date | null;
  activeUntil: Date | null;
};

export function scheduleWindow(rule: ScheduleRule): (date: Date) => boolean {
  const { windowStart, windowEnd } = rule;
  if (!windowStart || !windowEnd) return () => true;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: rule.timezone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (date: Date) => {
    const local = formatter.format(date);
    return windowStart < windowEnd
      ? local >= windowStart && local < windowEnd
      : local >= windowStart || local < windowEnd;
  };
}

export function nextSchedule(
  rule: ScheduleRule,
  after: Date,
  anchor = after,
): Date | null {
  const lower = Math.max(after.getTime() + 1, rule.activeFrom?.getTime() ?? 0);
  const ceiling = Math.min(
    rule.activeUntil?.getTime() ?? Infinity,
    lower + 370 * 86400000,
  );
  if (lower >= ceiling) return null;

  const inWindow = scheduleWindow(rule);
  const iterator =
    rule.kind === "CRON" && rule.cron
      ? CronExpressionParser.parse(rule.cron, {
          currentDate: new Date(lower - 1),
          endDate: new Date(ceiling),
          tz: rule.timezone,
          hashSeed: rule.cron + "\0" + rule.timezone,
        })
      : null;
  const interval = (rule.intervalMins ?? 1) * 60000;
  let nextInterval =
    anchor.getTime() +
    Math.ceil((lower - anchor.getTime()) / interval) * interval;

  while (true) {
    if (iterator && !iterator.hasNext()) return null;
    const candidate = iterator
      ? iterator.next().toDate()
      : new Date(nextInterval);
    if (candidate.getTime() >= ceiling) return null;

    if (inWindow(candidate)) return candidate;

    nextInterval += interval;
  }
}
