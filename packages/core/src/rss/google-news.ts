import { googleNewsRssSearch } from "../../../../browser-extension/rss-url.mjs";
import { publicLink } from "../collection/links";
import {
  defaultGoogleNewsPeriod,
  googleNewsPeriods,
} from "./google-news-period";

// Google News redirects noncanonical editions. Publish canonical parameters so
// the extension can fetch the search endpoint without following redirects.
const newsEditions: Partial<Record<string, [string, string, string]>> = {
  AR: ["es-419", "AR", "es-419"],
  BO: ["es-419", "US", "es-419"],
  BR: ["pt-BR", "BR", "pt-419"],
  CL: ["es-419", "CL", "es-419"],
  CU: ["es-419", "CU", "es-419"],
  LK: ["en-US", "US", "en"],
  MM: ["en-US", "US", "en"],
  MX: ["es-419", "MX", "es-419"],
  MY: ["ms-MY", "MY", "ms"],
  PH: ["en-PH", "PH", "en"],
  PT: ["pt-PT", "PT", "pt-150"],
  PY: ["es-419", "US", "es-419"],
};

export function googleNewsFeedUrl(
  domain: string,
  country: string,
  period: string,
) {
  const locale = new Intl.Locale("und-" + country).maximize();
  const region = locale.region ?? country;
  const localLanguage =
    locale.language === "zh" && locale.script
      ? "zh-" + locale.script
      : locale.language;
  const [hl, gl, language] = newsEditions[region] ?? [
    ["zh", "en"].includes(locale.language)
      ? locale.language + "-" + region
      : locale.language,
    region,
    localLanguage,
  ];
  const duration =
    googleNewsPeriods.find((option) => option === period) ??
    defaultGoogleNewsPeriod;
  const url = new URL(googleNewsRssSearch);
  url.search = new URLSearchParams({
    q: `site:${domain}${duration === "latest" ? "" : " when:" + duration}`,
    hl,
    gl,
    ceid: gl + ":" + language,
  }).toString();
  return url.href;
}

export function googleNewsArticle(address: string) {
  const url = publicLink(address);
  return (
    url?.origin === "https://news.google.com" &&
    /^\/(?:rss\/)?(?:articles|read)\/[^/]+$/.test(url.pathname)
  );
}

export function publisherLink(address: string, domain: string) {
  const host = publicLink(address)?.hostname.replace(/\.$/, "");
  return host === domain || host?.endsWith("." + domain) === true;
}
