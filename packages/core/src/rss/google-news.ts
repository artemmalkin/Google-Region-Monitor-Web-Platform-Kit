import { googleNewsRssSearch } from "../../../../browser-extension/rss-url.mjs";
import { publicLink } from "../collection/links";

export function googleNewsFeedUrl(
  domain: string,
  country: string,
  days: number,
) {
  const locale = new Intl.Locale("und-" + country).maximize();
  const region = locale.region ?? country;
  const language =
    locale.language === "zh" && locale.script
      ? "zh-" + locale.script
      : locale.language;
  const url = new URL(googleNewsRssSearch);
  url.search = new URLSearchParams({
    q: `site:${domain} when:${days}d`,
    hl: locale.language + "-" + region,
    gl: region,
    ceid: region + ":" + language,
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
