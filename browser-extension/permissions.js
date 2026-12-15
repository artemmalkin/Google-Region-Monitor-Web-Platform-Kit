import {
  connectionKeys,
  connectionSettings,
  registerSiteBridge,
} from "./connection.js";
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
  if (!allowed) return;
  if (!registered.some(({ id }) => id === trackingScript))
    await chrome.scripting.registerContentScripts([
      {
        id: trackingScript,
        matches: pageAccess.origins,
        js: ["clean-tracking.js"],
        runAt: "document_start",
        allFrames: true,
        persistAcrossSessions: true,
      },
    ]);
  if (!settings) return;
  await registerSiteBridge(settings.website);
  const history = {
    id: historyScript,
    matches: pageAccess.origins,
    js: ["history-badge.js"],
    css: ["history-badge.css"],
    runAt: "document_idle",
    persistAcrossSessions: true,
  };
  const existing = registered.find(({ id }) => id === historyScript);
  if (!existing) await chrome.scripting.registerContentScripts([history]);
  else if (!existing.css?.includes(history.css[0]))
    await chrome.scripting.updateContentScripts([history]);
}

export function startPageAccess() {
  if (!chrome.permissions || !chrome.scripting) return;
  let pending = Promise.resolve();
  function sync() {
    pending = pending.then(syncScripts).catch(() => undefined);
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
