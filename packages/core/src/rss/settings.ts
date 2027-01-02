import { z } from "zod";
import { publicLink } from "../collection/links";
import {
  defaultGoogleNewsPeriod,
  googleNewsPeriods,
} from "./google-news-period";

export const rssKeywordsInput = z
  .array(z.string().trim().min(1).max(2048))
  .max(100);

export const rssSettingsId = "rss";
export const defaultRssSettings = {
  enabled: true,
  intervalMins: 60,
  retentionDays: 3,
  timezone: "UTC",
  aggregatorFallback: true,
  googleNewsPeriod: defaultGoogleNewsPeriod,
  gdeltEnabled: false,
};
const rssScanInterval = z.int().min(5).max(10080);

export const rssSettingsInput = z.strictObject({
  enabled: z.boolean(),
  intervalMins: rssScanInterval,
  retentionDays: z.int().min(1).max(365),
  aggregatorFallback: z.boolean().optional(),
  googleNewsPeriod: z.enum(googleNewsPeriods).optional(),
  gdeltEnabled: z.boolean().optional(),
  timezone: z
    .string()
    .min(1)
    .max(100)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return !/^[+-]/.test(value);
      } catch {
        return false;
      }
    }),
});
export const rssUrlInput = z
  .string()
  .trim()
  .max(4096)
  .refine((url) => Boolean(publicLink(url)));
export const rssUrlsInput = z
  .array(rssUrlInput)
  .max(10)
  .transform((urls) => [
    ...new Set(
      urls.map((url) => {
        const parsed = new URL(url);
        parsed.hash = "";
        return parsed.href;
      }),
    ),
  ]);

export const rssFeedInput = z
  .strictObject({
    enabled: z.boolean(),
    intervalMins: rssScanInterval.nullable().optional(),
    url: z.union([rssUrlInput, z.literal("")]).optional(),
    urls: rssUrlsInput.optional(),
  })
  .refine(({ url, urls }) => (url === undefined) !== (urls === undefined));

export function rssFeedChange(urls: string[]) {
  return {
    manual: urls.length > 0,
    url: urls[0] ?? null,
    additionalUrls: urls.slice(1),
    endpointErrors: {},
    usingAggregator: false,
    nextAt: new Date(),
    lastError: null,
    failures: 0,
    lease: null,
    phase: null,
    scanStartedAt: null,
    etag: null,
    lastModified: null,
  };
}

const dayMs = 86_400_000;

function localFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function calendarOffset(day: string, days: number) {
  return new Date(Date.parse(day + "T00:00:00Z") + days * dayMs)
    .toISOString()
    .slice(0, 10);
}

// Find the first instant of the local date, including zones that skip midnight.
function localStart(formatter: Intl.DateTimeFormat, day: string) {
  const utc = Date.parse(day + "T00:00:00Z");
  let lo = utc - 2 * dayMs;
  let hi = utc + 2 * dayMs;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (formatter.format(mid) < day) lo = mid + 1;
    else hi = mid;
  }
  return new Date(lo);
}

export function rssRetentionStart(now: Date, days: number, timeZone: string) {
  const local = localFormatter(timeZone);
  return localStart(local, calendarOffset(local.format(now), 1 - days));
}

export function rssSearchWindow(
  period: string,
  dateRange: { from: string; to: string } | undefined,
  now: Date,
  timeZone: string,
) {
  if (period === "custom" && dateRange) {
    const local = localFormatter(timeZone);
    return {
      gte: localStart(local, dateRange.from),
      lt: localStart(local, calendarOffset(dateRange.to, 1)),
      lte: now,
    };
  }
  const hours: Record<string, number> = {
    hour: 1,
    day: 24,
    week: 168,
    month: 720,
    year: 8760,
  };
  const age = hours[period];
  return {
    ...(age && { gte: new Date(now.getTime() - age * 3_600_000) }),
    lte: now,
  };
}

export const rssCountryInput = z.strictObject({
  enabled: z.boolean().nullable(),
});

// Published reports retain their original monitoring window. Allow discoveries
// after publication up to the end of the report's local date or explicit range.
export function routedReportWindow(
  period: string,
  dates: { from: string; to: string } | undefined,
  publishedAt: Date,
  now: Date,
  timeZone: string,
) {
  const window = rssSearchWindow(period, dates, publishedAt, timeZone);
  if (period === "custom" || !window.gte) return { ...window, lte: now };
  const local = localFormatter(timeZone);
  const end = localStart(local, calendarOffset(local.format(publishedAt), 1));
  const lte =
    period === "hour"
      ? new Date(Math.min(+now, +publishedAt + 3_600_000))
      : now;
  return { ...window, lt: end, lte };
}
