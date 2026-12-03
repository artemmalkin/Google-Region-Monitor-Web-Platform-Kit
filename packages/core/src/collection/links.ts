import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request } from "node:https";
import ipaddr from "ipaddr.js";
import { google } from "./plan";

const publicV6 = ipaddr.IPv6.parse("2000::");
const timeout = 2500;
// eslint-disable-next-line no-control-regex -- URL parsing can silently strip control characters.
const unsafeLinkCharacters = /[\u0000-\u0020\u007f]/;

export function isPublicIp(value: string) {
  if (!ipaddr.isValid(value)) return false;
  const address = ipaddr.parse(value);
  // A mapped or translated address is never needed for these connections.
  return (
    address.range() === "unicast" &&
    (address instanceof ipaddr.IPv4 || address.match(publicV6, 3))
  );
}

export function publicLink(value: string): URL | null {
  if (value.length > 4096 || unsafeLinkCharacters.test(value.trim()))
    return null;
  try {
    const url = new URL(value.trim());
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port
    )
      return null;
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const literal = ipaddr.isValid(host);
    if (
      literal
        ? !isPublicIp(host)
        : !host.includes(".") ||
          /(?:^|\.)(?:localhost|local|internal|onion|home\.arpa)$/.test(host)
    )
      return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function containsSecret(value: string, secret: string) {
  if (!secret) return false;
  if (value.includes(secret)) return true;
  try {
    return decodeURIComponent(value).includes(secret);
  } catch {
    return false;
  }
}

export function googleWrapper(url: URL) {
  return url.origin === google && !url.username && !url.password;
}

export function gotoLink(candidate: string, base: string): URL | null {
  try {
    const url = new URL(candidate, base);
    if (
      !googleWrapper(url) ||
      url.pathname !== "/goto" ||
      !url.searchParams.get("url") ||
      url.href.length > 4096
    )
      return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function directLink(candidate: string, base: string): URL | null {
  try {
    if (!candidate.trim() || candidate.length > 4096) return null;
    const parsed = new URL(candidate, base);
    if (googleWrapper(parsed) && parsed.pathname === "/url") {
      const target = publicLink(
        parsed.searchParams.get("q") || parsed.searchParams.get("url") || "",
      );
      if (target && !isServiceLink(target)) return target;
      return null;
    }
    if (!/^https?:\/\/|^\/\//i.test(candidate.trim())) return null;
    const url = publicLink(parsed.href);
    return url && !isServiceLink(url) ? url : null;
  } catch {
    return null;
  }
}

function isServiceLink(url: URL) {
  return (
    (googleWrapper(url) &&
      /^\/(?:goto|url|search|preferences|aclk|sorry)(?:\/|$)/.test(
        url.pathname,
      )) ||
    url.hostname === "translate.google.com" ||
    url.hostname.endsWith(".googleusercontent.com")
  );
}

export type RedirectServices = {
  addresses(hostname: string): Promise<LookupAddress[]>;
  location(url: URL, address: LookupAddress): Promise<string | null>;
};

async function addresses(hostname: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<LookupAddress[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const redirectServices: RedirectServices = {
  addresses,
  location(url, address) {
    return new Promise((resolve) => {
      // The TLS hostname stays www.google.com. Only the socket address is pinned.
      const req = request(
        url,
        {
          method: "GET",
          agent: false,
          family: address.family,
          lookup: (_host, _options, callback) =>
            callback(null, address.address, address.family),
          signal: AbortSignal.timeout(timeout),
        },
        (res) => {
          const location = res.headers.location;
          res.destroy();
          resolve(location ?? null);
        },
      );
      req.on("error", () => resolve(null));
      req.end();
    });
  },
};

export async function resolveGoogleGoto(
  value: string,
  services = redirectServices,
  maxHops = 3,
) {
  let current = gotoLink(value, google);
  const visited = new Set<string>();
  try {
    for (let hop = 0; hop < maxHops && current; hop++) {
      if (visited.has(current.href)) return null;
      visited.add(current.href);
      const ips = await services.addresses(current.hostname);
      if (!ips.length || ips.some(({ address }) => !isPublicIp(address)))
        return null;
      const location = await services.location(
        current,
        ips.find((address) => address.family === 4) ?? ips[0],
      );
      if (!location) return null;

      const next = gotoLink(location, current.href);
      if (next) {
        current = next;
        continue;
      }

      const target = directLink(location, current.href);
      if (!target) return null;
      const host = target.hostname.replace(/^\[|\]$/g, "");
      if (ipaddr.isValid(host)) return target.href;
      const destinations = await services.addresses(host);
      if (
        !destinations.length ||
        destinations.some(({ address }) => !isPublicIp(address))
      )
        return null;
      // Final result sites are links only; the resolver never requests them.
      return target.href;
    }
    return null;
  } catch {
    return null;
  }
}
