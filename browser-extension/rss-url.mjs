export const googleNewsRssSearch = "https://news.google.com/rss/search";

/** @param {URL} url */
export function isGoogleNewsRssSearch(url) {
  return url.origin + url.pathname === googleNewsRssSearch;
}

/** @param {URL} url */
export function publicRssParameters(url) {
  if (!isGoogleNewsRssSearch(url))
    return [...url.searchParams].every(
      ([name, value]) => name === "feed" && /^[a-z0-9_-]{1,24}$/i.test(value),
    );

  const { searchParams } = url;
  const query = searchParams.get("q");
  if (!query?.trim() || query.length > 1200 || /[\r\n\t]/.test(query))
    return false;
  const locales = {
    hl: /^[a-z]{2,3}(?:-(?:[a-z]{2,8}|[0-9]{3})){0,2}$/i,
    gl: /^[a-z]{2}$/i,
    ceid: /^[a-z]{2}:[a-z]{2,3}(?:-(?:[a-z]{2,8}|[0-9]{3})){0,2}$/i,
  };
  return [...searchParams].every(
    ([name, value]) =>
      searchParams.getAll(name).length === 1 &&
      (name === "q" ||
        (Object.hasOwn(locales, name) &&
          locales[/** @type {keyof typeof locales} */ (name)].test(value))),
  );
}

/**
 * @param {URL} from
 * @param {string} location
 */
export function googleNewsRedirect(from, location) {
  if (!location || !isGoogleNewsRssSearch(from)) return null;
  try {
    const target = new URL(location, from);
    if (
      !isGoogleNewsRssSearch(target) ||
      target.username ||
      target.password ||
      target.href.length > 4096 ||
      !publicRssParameters(target) ||
      target.searchParams.get("q") !== from.searchParams.get("q")
    )
      return null;
    target.hash = "";
    return target;
  } catch {
    return null;
  }
}
