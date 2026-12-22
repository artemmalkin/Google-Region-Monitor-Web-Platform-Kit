export type SearchDateRange = { from: string; to: string };

export const yesterdayTodayPeriod = "yesterday_today";

export function yesterdayTodayRange(
  now: Date,
  timeZone?: string,
): SearchDateRange {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const { year, month, day } = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  const today = `${year.padStart(4, "0")}-${month}-${day}`;
  const yesterday = new Date(today + "T00:00:00Z");
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  return { from: yesterday.toISOString().slice(0, 10), to: today };
}

export const google = "https://www.google.com";
const periods = {
  hour: "h",
  day: "d",
  week: "w",
  month: "m",
  year: "y",
  all: "",
};
const languages = new Map(
  "ar bg ca zh-CN zh-TW hr cs da nl en et fi fr de el iw hu is id it ja ko lv lt no pl pt ro ru sr sk sl es sv th tr vi"
    .split(" ")
    .map((code) => [code.toLowerCase(), code]),
);
const localeAliases = new Map(
  Object.entries({
    "en-gb": "en",
    "fr-ca": "fr",
    "pt-br": "pt",
    "pt-pt": "pt",
    "es-419": "es",
    "sr-latn": "sr",
    he: "iw",
  }),
);

export function resultLanguageFilter(requested: string | string[]) {
  const values = (
    Array.isArray(requested) ? requested : requested.split(/[,;|\s]+/)
  )
    .map((item) =>
      item
        .trim()
        .replace(/^lang_/i, "")
        .toLowerCase(),
    )
    .filter(Boolean);
  const codes = values.map((value) =>
    languages.get(localeAliases.get(value) ?? value),
  );
  if (codes.some((code) => !code)) return "";
  return [...new Set(codes)].map((code) => "lang_" + code).join("|");
}

export type GoogleSearchSettings = {
  region?: string;
  interfaceLang?: string;
  resultLangs?: string | string[];
  resultLanguageFilter?: string;
  period?: string;
  dateRange?: SearchDateRange;
  allowedDomains?: string[];
  excludedDomains?: string[];
  mode?: string;
  searchType?: string;
};

export function googleSearchUrl(
  query: string,
  config: GoogleSearchSettings,
  source: string = "web",
) {
  const url = new URL("/search", google);
  url.searchParams.set("q", query);
  const interfaceLang = config.interfaceLang?.trim() ?? "";
  const region = config.region?.trim() ?? "";
  if (/^[A-Za-z]{2}(?:-[A-Za-z0-9]{2,8})*$/.test(interfaceLang))
    url.searchParams.set("hl", interfaceLang);
  if (/^[A-Za-z]{2}$/.test(region))
    url.searchParams.set("gl", region.toUpperCase());
  const lr =
    config.resultLanguageFilter ??
    resultLanguageFilter(config.resultLangs ?? []);
  if (lr) url.searchParams.set("lr", lr);
  const period = periods[config.period as keyof typeof periods];
  if (typeof period === "string" && period)
    url.searchParams.set("tbs", "qdr:" + period);
  if (config.period === "custom" && config.dateRange) {
    const { from, to } = config.dateRange;
    const googleDate = (value: string) => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      return match && `${Number(match[2])}/${Number(match[3])}/${match[1]}`;
    };
    const first = googleDate(from);
    const last = googleDate(to);
    if (first && last && from <= to)
      url.searchParams.set("tbs", `cdr:1,cd_min:${first},cd_max:${last}`);
  }
  if (source === "scrape") url.searchParams.set("filter", "0");
  if (source === "news" || source === "ai_mode")
    url.searchParams.set("udm", source === "news" ? "12" : "50");
  return url;
}

export function manualSearchUrls(
  query: string,
  settings: GoogleSearchSettings,
) {
  const sources =
    settings.mode === "2captcha_scrape"
      ? ["scrape"]
      : settings.searchType === "web_news"
        ? ["web", "news"]
        : [settings.searchType ?? "web"];
  if (settings.mode === "combined") sources.push("scrape");
  const domains = (items: string[] = []) =>
    items
      .map((item) =>
        item
          .trim()
          .toLowerCase()
          .replace(/^\*?\./, ""),
      )
      .filter((item) => /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(item));
  const allow = domains(settings.allowedDomains).map(
    (domain) => "site:" + domain,
  );
  const deny = domains(settings.excludedDomains).map(
    (domain) => "-site:" + domain,
  );
  const filtered = [
    query,
    ...(allow.length
      ? [allow.length === 1 ? allow[0] : "(" + allow.join(" OR ") + ")"]
      : []),
    ...deny,
  ].join(" ");
  return sources.map((source) => ({
    source,
    url: googleSearchUrl(filtered, settings, source).href,
  }));
}
