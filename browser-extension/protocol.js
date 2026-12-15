export const channel = "grm-companion";
export const protocolVersion = 1;
export const capability = "goto.resolve";
export const pageAccess = { origins: ["http://*/*", "https://*/*"] };

export function siteOrigin(input) {
  if (typeof input !== "string" || !input.trim()) return null;
  const address = input.trim();
  const localhost = /^(?:localhost|127\.0\.0\.1)(?=[:/?#]|$)/i.test(address);
  try {
    const url = new URL(
      /^[a-z][a-z\d+.-]*:\/\//i.test(address)
        ? address
        : (localhost ? "http://" : "https://") + address,
    );
    if (
      url.username ||
      url.password ||
      (url.protocol !== "https:" &&
        !(
          url.protocol === "http:" &&
          ["localhost", "127.0.0.1"].includes(url.hostname)
        ))
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function gotoUrl(input, base = "https://www.google.com") {
  if (typeof input !== "string" || input.length > 4096) return null;
  try {
    const url = new URL(input, base);
    if (
      url.origin !== "https://www.google.com" ||
      url.username ||
      url.password ||
      url.pathname !== "/goto" ||
      !url.searchParams.get("url")
    )
      return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function destinationUrl(location, source) {
  try {
    let url = new URL(location, source);
    if (url.origin === "https://www.google.com" && url.pathname === "/url") {
      const embedded = url.searchParams.get("q") ?? url.searchParams.get("url");
      if (!embedded) return null;
      url = new URL(embedded);
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      (url.origin === "https://www.google.com" &&
        /^\/(?:goto|url|search|aclk|sorry|preferences)(?:\/|$)/.test(
          url.pathname,
        ))
    )
      return null;
    return url.href.length <= 4096 ? url.href : null;
  } catch {
    return null;
  }
}

export async function resolveGoto(input, readLocation) {
  const visited = new Set();
  let source = gotoUrl(input);
  for (let hop = 0; source && hop < 3 && !visited.has(source); hop++) {
    visited.add(source);
    const location = await readLocation(source);
    if (!location) return null;
    const next = gotoUrl(location, source);
    if (!next) return destinationUrl(location, source);
    source = next;
  }
  return null;
}
