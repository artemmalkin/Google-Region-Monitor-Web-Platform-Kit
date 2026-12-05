const tracking =
  /^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|yclid|msclkid|mc_cid|mc_eid)$/i;

/** @param {string} address */
export function dailyUrl(address) {
  if (
    typeof address !== "string" ||
    address.length > 4096 ||
    !/^https?:\/\//i.test(address) ||
    /\s/.test(address)
  )
    return null;
  try {
    const url = new URL(address);
    const host = url.hostname.replace(/\.$/, "");
    if (
      url.username ||
      url.password ||
      !host.includes(".") ||
      host.includes(":") ||
      /^\d+(?:\.\d+)+$/.test(host) ||
      /(?:^|\.)(?:localhost|local|internal|onion|home\.arpa)$/.test(host)
    )
      return null;
    url.hostname = host;
    url.hash = "";
    const query = new URLSearchParams();
    for (const [name, value] of url.searchParams)
      if (!tracking.test(name)) query.append(name, value);
    url.search = query.toString();
    return url.href.length <= 4096 ? url.href : null;
  } catch {
    return null;
  }
}
