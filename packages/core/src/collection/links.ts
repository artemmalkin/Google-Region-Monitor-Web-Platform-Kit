import ipaddr from "ipaddr.js";
import { createHash } from "node:crypto";
import { google } from "./plan";

const publicV6 = ipaddr.IPv6.parse("2000::");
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

export function gotoKey(url: string) {
  return createHash("sha256").update(url).digest("hex");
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
