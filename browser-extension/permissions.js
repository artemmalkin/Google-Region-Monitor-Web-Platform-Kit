import {
  connectionKeys,
  connectionSettings,
  registerSiteBridge,
} from "./connection.js";
import { recordDiagnostic } from "./diagnostics.js";
import { pageAccess } from "./protocol.js";

const historyScript = "grm-daily-link-badge";
const siteScript = "grm-website";
const trackingScript = "grm-clean-tracking";

async function syncScripts() {
  const settings = connectionSettings(
    await chrome.storage.local.get(connectionKeys),
  );
  const registered = await chrome.scripting.getRegisteredContentScripts({
    ids: [historyScript, siteScript, trackingScript],
  });
  const allowed = await chrome.permissions.contains(pageAccess);
  if (!allowed || !settings) {
    const ids = registered.map(({ id }) => id);
    const remove = allowed ? ids.filter((id) => id !== trackingScript) : ids;
    if (remove.length)
      await chrome.scripting.unregisterContentScripts({ ids: remove });
  }
  if (!allowed) {
    void recordDiagnostic(settings, "permissions", { reason: "no_permission" });
    return;
  }
  const tracking = {
    id: trackingScript,
    matches: pageAccess.origins,
    js: ["content-runtime.js", "clean-tracking.js"],
    runAt: "document_start",
    allFrames: true,
    persistAcrossSessions: true,
  };
  const existingTracking = registered.find(({ id }) => id === trackingScript);
  if (!existingTracking)
    await chrome.scripting.registerContentScripts([tracking]);
  else if (existingTracking.js?.[0] !== tracking.js[0])
    await chrome.scripting.updateContentScripts([tracking]);
  if (!settings) return;
  await registerSiteBridge(settings.website);
  const history = {
    id: historyScript,
    matches: pageAccess.origins,
    js: ["content-runtime.js", "history-badge.js"],
    css: ["history-badge.css"],
    runAt: "document_idle",
    persistAcrossSessions: true,
  };
  const existing = registered.find(({ id }) => id === historyScript);
  if (!existing) {
    await chrome.scripting.registerContentScripts([history]);
    void recordDiagnostic(settings, "scripts");
  } else if (
    existing.js?.[0] !== history.js[0] ||
    !existing.css?.includes(history.css[0])
  ) {
    await chrome.scripting.updateContentScripts([history]);
    void recordDiagnostic(settings, "scripts");
  }
}

export function startPageAccess() {
  if (!chrome.permissions || !chrome.scripting) return;
  let pending = Promise.resolve();
  function sync() {
    pending = pending
      .then(syncScripts)
      .catch(async () => {
        const settings = connectionSettings(
          await chrome.storage.local.get(connectionKeys),
        );
        await recordDiagnostic(settings, "scripts", {
          reason: "browser_error",
        });
      })
      .catch(() => undefined);
  }
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    sync();
    if (reason === "install")
      void chrome.tabs
        .create({ url: chrome.runtime.getURL("popup.html") })
        .catch(() => undefined);
  });
  chrome.runtime.onStartup.addListener(sync);
  chrome.permissions.onAdded.addListener(sync);
  chrome.permissions.onRemoved.addListener(sync);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && connectionKeys.some((key) => key in changes))
      sync();
  });
  sync();
}
