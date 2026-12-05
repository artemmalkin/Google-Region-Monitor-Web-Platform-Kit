import { dailyUrl } from "./daily-url.mjs";

export const historyOrigins = ["http://*/*", "https://*/*"];
export const historyScript = "grm-daily-link-badge";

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

export async function requestHistory(website, token, key) {
  const endpoint = new URL("/api/v1/companion/v1/history/lookup", website);
  endpoint.searchParams.set("key", key);
  const response = await fetch(endpoint, {
    headers: { Authorization: "Bearer " + token },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) return null;
  return (await response.json()).matched === true;
}

export async function checkTabHistory(sender) {
  if (!sender.tab || sender.tab.incognito || sender.frameId !== 0)
    return { matched: false };
  const { website, companionToken, historyToken, historyEnabled } =
    await chrome.storage.local.get([
      "website",
      "companionToken",
      "historyToken",
      "historyEnabled",
    ]);
  const token = companionToken || historyToken;
  if (!website || !token || !(historyEnabled ?? Boolean(historyToken)))
    return { matched: false };
  const address = sender.tab.url ?? sender.url;
  if (!address || new URL(address).origin === website)
    return { matched: false };
  const key = await historyKey(address);
  if (!key) return { matched: false };
  return {
    matched: (await requestHistory(website, token, key)) === true,
  };
}
