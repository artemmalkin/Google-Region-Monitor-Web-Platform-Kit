import { pageAccess, siteOrigin } from "./protocol.js";

const alarmName = "grm-background-companion";
export const connectionKeys = ["website", "companionToken", "historyToken"];

export function connectionSettings(saved) {
  const website = siteOrigin(saved.website);
  const token = saved.companionToken || saved.historyToken;
  return website &&
    typeof token === "string" &&
    /^grm_[A-Za-z0-9_-]{43}$/.test(token)
    ? { website, token }
    : null;
}

export async function extensionRequest(settings, action, body, signal) {
  const endpoint = new URL(
    "/api/v1/companion/v1/extension/" + action,
    settings.website,
  );
  const timeout = AbortSignal.timeout(6000);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + settings.token,
    },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) return null;
  return response.status === 204 ? true : response.json();
}

export async function processCompanion(settings, resolve, signal) {
  const pulse = await extensionRequest(
    settings,
    "pulse",
    { claim: true },
    signal,
  );
  const job = pulse?.job;
  if (!job || signal.aborted) return false;
  const target = await resolve(job.url);
  if (target === undefined || signal.aborted) return false;
  return Boolean(
    await extensionRequest(
      settings,
      "complete",
      { leaseId: job.leaseId, target },
      signal,
    ),
  );
}

export async function registerSiteBridge(website) {
  if (!website || !chrome.scripting) return;
  const url = new URL(website);
  const pattern = url.protocol + "//" + url.hostname + "/*";
  const id = "grm-website";
  const [registered] = await chrome.scripting.getRegisteredContentScripts({
    ids: [id],
  });
  if (registered) {
    if (registered.matches?.[0] !== pattern)
      await chrome.scripting.updateContentScripts([{ id, matches: [pattern] }]);
  } else
    await chrome.scripting.registerContentScripts([
      {
        id,
        matches: [pattern],
        js: ["site-bridge.js"],
        runAt: "document_idle",
      },
    ]);
}

export function startBackgroundConnection(resolve) {
  if (!chrome.alarms) return;
  let active;
  let timer;

  async function permittedConnection() {
    if (!(await chrome.permissions.contains(pageAccess))) return null;
    return connectionSettings(await chrome.storage.local.get(connectionKeys));
  }

  async function verifyAlarm() {
    const settings = await permittedConnection();
    if (!settings) {
      await chrome.alarms.clear(alarmName);
      return;
    }
    if (!(await chrome.alarms.get(alarmName)))
      await chrome.alarms.create(alarmName, { periodInMinutes: 0.5 });
  }

  async function poll() {
    if (active) return;
    clearTimeout(timer);
    const cycle = new AbortController();
    active = cycle;
    try {
      const settings = await permittedConnection();
      if (
        settings &&
        !cycle.signal.aborted &&
        (await processCompanion(settings, resolve, cycle.signal))
      )
        timer = setTimeout(() => void poll(), 3300);
    } catch {
      // The alarm retries a transient service failure even with every site tab closed.
    } finally {
      active = undefined;
      if (cycle.signal.aborted) void poll();
    }
  }

  function restart() {
    clearTimeout(timer);
    active?.abort();
    void verifyAlarm()
      .then(() => poll())
      .catch(() => undefined);
  }

  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === alarmName) void poll();
  });
  chrome.runtime.onInstalled.addListener(restart);
  chrome.runtime.onStartup.addListener(restart);
  chrome.permissions.onAdded.addListener(restart);
  chrome.permissions.onRemoved.addListener(restart);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (
      area === "local" &&
      connectionKeys.some((name) => Object.hasOwn(changes, name))
    )
      restart();
  });
  // Chromium may clear its alarms on restart or after restoring an extension.
  void verifyAlarm().catch(() => undefined);
}
