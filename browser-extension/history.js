import { connectionKeys, connectionSettings } from "./connection.js";
import {
  recordDiagnostic,
  requestFailure,
  versionHeader,
} from "./diagnostics.js";
import { dailyUrl } from "./daily-url.mjs";
import { pageAccess } from "./protocol.js";

const maxBatch = 100;
const cacheDuration = 60_000;
let cache;

export async function historyKey(address) {
  const clean = dailyUrl(address);
  if (!clean) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(clean),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function lookup(settings, keys) {
  const endpoint = new URL(
    "/api/v1/companion/v1/history/lookup",
    settings.website,
  );
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + settings.token,
      ...versionHeader(),
    },
    body: JSON.stringify({ keys }),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) {
    void recordDiagnostic(settings, "history", {
      reason: "http",
      statusCode: response.status,
    });
    return null;
  }
  const { matches } = await response.json();
  if (!Array.isArray(matches)) {
    void recordDiagnostic(settings, "history", { reason: "bad_response" });
    return null;
  }
  return new Map(
    matches.map(({ key, fileNames }) => [
      key,
      Array.isArray(fileNames)
        ? fileNames.filter((name) => typeof name === "string")
        : [],
    ]),
  );
}

export async function checkPageHistory(sender, addresses) {
  if (
    !sender.tab ||
    sender.tab.incognito ||
    sender.frameId !== 0 ||
    !/^https?:\/\//i.test(sender.url ?? sender.tab.url ?? "") ||
    !Array.isArray(addresses) ||
    !addresses.length ||
    addresses.length > maxBatch
  )
    return null;
  const settings = connectionSettings(
    await chrome.storage.local.get(connectionKeys),
  );
  if (!settings || settings.website === sender.origin) return null;
  if (!(await chrome.permissions.contains(pageAccess))) {
    void recordDiagnostic(settings, "history", { reason: "no_permission" });
    return null;
  }
  if (cache?.website !== settings.website || cache.token !== settings.token)
    cache = { ...settings, links: new Map() };
  const links = cache.links;
  const keys = await Promise.all(
    addresses.map((address) =>
      typeof address === "string" && !address.startsWith(settings.website + "/")
        ? historyKey(address)
        : null,
    ),
  );
  const now = Date.now();
  const missing = [...new Set(keys)].filter(
    (key) => key && (links.get(key)?.expires ?? 0) <= now,
  );
  if (missing.length) {
    const matches = await lookup(settings, missing).catch((error) => {
      void recordDiagnostic(settings, "history", requestFailure(error));
      return null;
    });
    if (!matches) return null;
    for (const key of missing) {
      links.delete(key);
      links.set(key, {
        fileNames: matches.get(key) ?? null,
        expires: now + cacheDuration,
      });
    }
    while (links.size > 2000) links.delete(links.keys().next().value);
  }
  const fileNames = keys.map((key) => links.get(key)?.fileNames ?? null);
  void recordDiagnostic(settings, "history", {
    count: keys.filter(Boolean).length,
    matched: fileNames.filter((files) => files !== null).length,
  });
  return { fileNames };
}
