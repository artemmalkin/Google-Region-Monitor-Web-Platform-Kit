import { pageAccess, siteOrigin } from "./protocol.js";
import {
  diagnosticBatch,
  recordDiagnostic,
  requestFailure,
  updateDiagnostics,
  versionHeader,
} from "./diagnostics.js";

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

export async function extensionRequest(
  settings,
  action,
  body,
  signal,
  onFailure,
) {
  const endpoint = new URL(
    "/api/v1/companion/v1/extension/" + action,
    settings.website,
  );
  const timeout = AbortSignal.timeout(6000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + settings.token,
        ...versionHeader(),
      },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      onFailure?.({ reason: "http", statusCode: response.status });
      return null;
    }
    return response.status === 204 ? true : await response.json();
  } catch (error) {
    if (!signal?.aborted) onFailure?.(requestFailure(error));
    throw error;
  }
}

export async function processCompanion(settings, resolve, signal) {
  const batch = (await diagnosticBatch(settings)) ?? [];
  let failure;
  const onFailure = (details) => {
    failure = details;
    void recordDiagnostic(settings, "connection", details);
  };
  const body = {
    claim: true,
    ...(batch.length && {
      events: batch.map(({ id, event }) => ({ id, ...event })),
    }),
  };
  let pulse = await extensionRequest(
    settings,
    "pulse",
    body,
    signal,
    onFailure,
  );
  if (!pulse && batch.length && failure?.statusCode === 400)
    pulse = await extensionRequest(
      settings,
      "pulse",
      { claim: true },
      signal,
      onFailure,
    );
  if (pulse?.capabilities) {
    await updateDiagnostics(
      settings,
      pulse.diagnostics === true,
      pulse.diagnosticsAccepted ? batch : [],
    );
    if (pulse.capabilities.history === false)
      void recordDiagnostic(settings, "history", {
        reason: "no_history_access",
      });
  }
  const job = pulse?.job;
  if (!job || signal.aborted) return false;
  const target = await resolve(job.url, settings);
  if (target === undefined || signal.aborted) return false;
  return Boolean(
    await extensionRequest(
      settings,
      "complete",
      { leaseId: job.leaseId, target },
      signal,
      (details) => void recordDiagnostic(settings, "goto_submit", details),
    ),
  );
}

export async function registerSiteBridge(website) {
  if (!website || !chrome.scripting) return;
  const url = new URL(website);
  const pattern = url.protocol + "//" + url.hostname + "/*";
  const id = "grm-website";
  const js = ["content-runtime.js", "site-bridge.js"];
  const [registered] = await chrome.scripting.getRegisteredContentScripts({
    ids: [id],
  });
  if (registered) {
    if (registered.matches?.[0] !== pattern || registered.js?.[0] !== js[0])
      await chrome.scripting.updateContentScripts([
        { id, matches: [pattern], js },
      ]);
  } else
    await chrome.scripting.registerContentScripts([
      {
        id,
        matches: [pattern],
        js,
        runAt: "document_idle",
      },
    ]);
}

export function startBackgroundConnection(resolve) {
  if (!chrome.alarms) return;
  let active;
  let timer;

  async function permittedConnection() {
    const settings = connectionSettings(
      await chrome.storage.local.get(connectionKeys),
    );
    if (!settings) return null;
    if (await chrome.permissions.contains(pageAccess)) return settings;
    void recordDiagnostic(settings, "permissions", { reason: "no_permission" });
    return null;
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
