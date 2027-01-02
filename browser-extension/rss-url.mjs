export const googleNewsRssSearch = "https://news.google.com/rss/search";

/** @param {string | URL} value */
export function isGoogleNewsUrl(value) {
  try {
    const url = typeof value === "string" ? new URL(value) : value;
    return url.hostname.replace(/\.$/, "") === "news.google.com";
  } catch {
    return false;
  }
}

/** @param {URL} url */
export function isGoogleNewsRssSearch(url) {
  return url.origin + url.pathname === googleNewsRssSearch;
}

/** @param {URL} url */
export function publicRssParameters(url) {
  return [...url.searchParams].every(
    ([name, value]) => name === "feed" && /^[a-z0-9_-]{1,24}$/i.test(value),
  );
}
