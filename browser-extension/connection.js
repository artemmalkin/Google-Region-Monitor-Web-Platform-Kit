import { startRssRelay } from "./rss.js";
import { pageAccess, siteOrigin } from "./protocol.js";
import {
  diagnosticBatch,
  recordDiagnostic,
  requestFailure,
  updateDiagnostics,
  versionHeader,
} from "./diagnostics.js";

const alarmName = "grm-background-companion";
const browserKey = "grmGotoClientId";
const batchIntervalMs = 2500;
const defaultParallelism = 2;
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

export async function processCompanion(settings, resolve, signal, work) {
  const diagnostics = (await diagnosticBatch(settings)) ?? [];
  let failure;
  const onFailure = (details) => {
    failure = details;
    void recordDiagnostic(settings, "connection", details);
  };
  let useBatch = Boolean(work && !(work.legacyUntil > Date.now()));
  function requestPulse(events) {
    failure = undefined;
    return extensionRequest(
      settings,
      "pulse",
      {
        claim: true,
        ...(useBatch && {
          batch: { clientId: work.clientId, results: work.results },
        }),
        ...(events.length && {
          events: events.map(({ id, event }) => ({ id, ...event })),
        }),
      },
      signal,
      onFailure,
    );
  }
  let sentDiagnostics = diagnostics;
  let pulse = await requestPulse(sentDiagnostics);
  if (!pulse && sentDiagnostics.length && failure?.statusCode === 400) {
    sentDiagnostics = [];
    pulse = await requestPulse(sentDiagnostics);
  }
  if (
    !pulse &&
    useBatch &&
    failure?.statusCode === 400 &&
    !work.results.length
  ) {
    work.legacyUntil = Date.now() + 5 * 60_000;
    useBatch = false;
    pulse = await requestPulse(sentDiagnostics);
  }
  if (work)
    work.backoffMs = pulse ? 0 : failure?.statusCode === 429 ? 15000 : 5000;
  if (pulse?.capabilities) {
    work?.onRssMode?.(pulse.rss === true);
    await updateDiagnostics(
      settings,
      pulse.diagnostics === true,
      pulse.diagnosticsAccepted ? sentDiagnostics : [],
    );
    if (pulse.capabilities.history === false)
      void recordDiagnostic(settings, "history", {
        reason: "no_history_access",
      });
  }
  if (useBatch && Array.isArray(pulse?.jobs)) {
    work.results = [];
    const jobs = pulse.jobs.slice(0, 8);
    const flow = pulse.flow;
    work.intervalMs = Number.isInteger(flow?.batchIntervalMs)
      ? Math.min(15000, Math.max(1500, flow.batchIntervalMs))
      : batchIntervalMs;
    const parallelism = Number.isInteger(flow?.parallelism)
      ? Math.min(4, Math.max(1, flow.parallelism))
      : defaultParallelism;
    let position = 0;
    async function consume() {
      while (position < jobs.length && !signal.aborted) {
        const job = jobs[position++];
        let target;
        try {
          target = await resolve(job.url, settings);
        } catch {
          target = null;
        }
        if (target !== undefined && !signal.aborted)
          work.results.push({ leaseId: job.leaseId, target });
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(jobs.length, parallelism) }, consume),
    );
    return jobs.length > 0;
  }
  if (work?.results.length) return true;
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
  let work;
  let browserId;
  const rss = startRssRelay(extensionRequest);

  async function getBrowserId() {
    if (browserId) return browserId;
    const { [browserKey]: saved } = await chrome.storage.local.get(browserKey);
    if (typeof saved === "string" && /^[\da-f-]{36}$/i.test(saved)) {
      browserId = saved;
    } else {
      browserId = crypto.randomUUID();
      await chrome.storage.local.set({ [browserKey]: browserId });
    }
    return browserId;
  }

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
    const started = Date.now();
    try {
      const settings = await permittedConnection();
      if (!settings || cycle.signal.aborted) return;
      const clientId = await getBrowserId();
      if (cycle.signal.aborted) return;
      work ??= {
        clientId, results: [],
        onRssMode(enabled) {
          if (enabled) rss.start(settings, clientId);
          else rss.stop();
        },
      };
      if (await processCompanion(settings, resolve, cycle.signal, work)) {
        if (cycle.signal.aborted) return;
        const delay =
          work.legacyUntil > Date.now()
            ? 3300
            : Math.max(
                250,
                (work.intervalMs ?? batchIntervalMs) - (Date.now() - started),
              );
        timer = setTimeout(
          () => void poll(),
          Math.max(delay, work.backoffMs ?? 0),
        );
      }
    } catch {
      if (!cycle.signal.aborted && work?.results.length)
        timer = setTimeout(() => void poll(), 5000);
      // The alarm retries a transient service failure even with every site tab closed.
    } finally {
      active = undefined;
      if (cycle.signal.aborted) void poll();
    }
  }

  function restart() {
    clearTimeout(timer);
    active?.abort();
    rss.stop();
    work = undefined;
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
