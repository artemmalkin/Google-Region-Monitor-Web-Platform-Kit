import {
  connectionKeys,
  connectionSettings,
  extensionRequest,
  startBackgroundConnection,
} from "./connection.js";
import {
  diagnosticBatch,
  recordDiagnostic,
  requestFailure,
  updateDiagnostics,
} from "./diagnostics.js";
import { checkPageHistory } from "./history.js";
import { startPageAccess } from "./permissions.js";
import {
  capability,
  channel,
  pageAccess,
  protocolVersion,
  resolveGoto,
} from "./protocol.js";

void chrome.storage.local
  .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
  .catch(() => undefined);

const extensionOrigin = chrome.runtime.getURL("").replace(/\/$/, "");
const filter = { urls: ["https://www.google.com/goto*"] };
const requests = new Map();
const readings = new Map();
let resolving = 0;

function observe(details, location) {
  if (
    details.initiator === extensionOrigin &&
    details.tabId === -1 &&
    location
  ) {
    requests.get(details.url)?.(location);
  }
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const location = details.responseHeaders?.find(
      ({ name }) => name.toLowerCase() === "location",
    );
    observe(details, location?.value);
  },
  filter,
  ["responseHeaders"],
);

chrome.webRequest.onBeforeRedirect.addListener((details) => {
  observe(details, details.redirectUrl);
}, filter);

function fetchLocation(url) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let finished = false;
    let grace;
    let failure;
    const timeout = setTimeout(() => {
      failure = { reason: "timeout" };
      finish(null);
    }, 5000);
    function finish(location) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(grace);
      requests.delete(url);
      controller.abort();
      resolve({ location, failure });
    }
    requests.set(url, finish);
    fetch(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    })
      .then((response) => {
        if (response.status >= 400)
          failure = { reason: "http", statusCode: response.status };
        return response.headers.get("location");
      })
      .catch((error) => {
        if (!finished) failure = requestFailure(error);
        return null;
      })
      .then((location) => {
        if (finished) return;
        if (location) finish(location);
        else grace = setTimeout(() => finish(null), 350);
      });
  });
}

async function readLocation(url, onFailure) {
  let reading = readings.get(url);
  if (!reading) {
    reading = fetchLocation(url).finally(() => readings.delete(url));
    readings.set(url, reading);
  }
  const { location, failure } = await reading;
  if (failure) onFailure(failure);
  return location;
}

async function accept(message, sender) {
  const saved = await chrome.storage.local.get(connectionKeys);
  const settings = connectionSettings(saved);
  const website = settings?.website ?? saved.website;
  if (
    !website ||
    sender.origin !== website ||
    sender.frameId !== 0 ||
    !sender.tab ||
    !(await chrome.permissions.contains(pageAccess))
  )
    return { status: "disconnected" };
  if (message.type === "hello")
    return {
      status: "ready",
      capabilities: [capability],
      paired: Boolean(settings),
      version: chrome.runtime.getManifest?.().version,
    };
  if (message.type !== capability) return { status: "unsupported" };
  const target = await resolveAssignment(message.url, settings);
  return target === undefined ? { status: "busy" } : { status: "done", target };
}

async function resolveAssignment(url, settings) {
  if (resolving >= 4) {
    void recordDiagnostic(settings, "goto", { reason: "busy" });
    return undefined;
  }
  resolving++;
  try {
    let failure;
    const target = await resolveGoto(url, (hop) =>
      readLocation(hop, (details) => {
        failure = details;
      }),
    );
    void recordDiagnostic(
      settings,
      "goto",
      target ? undefined : (failure ?? { reason: "no_destination" }),
    );
    return target;
  } catch (error) {
    void recordDiagnostic(settings, "goto", { reason: "browser_error" });
    throw error;
  } finally {
    resolving--;
  }
}

async function acceptDiagnostic(message, sender) {
  const popup = sender.url === chrome.runtime.getURL("popup.html");
  const allowed = popup
    ? ["connection", "permissions", "update", "disconnect"]
    : sender.tab && !sender.tab.incognito && ["history_display", "tracking"];
  if (!allowed || !allowed.includes(message.action)) return;
  const settings = connectionSettings(
    await chrome.storage.local.get(connectionKeys),
  );
  if (!settings) return;
  if (popup && message.action === "connection" && message.diagnostics === true)
    await updateDiagnostics(settings, true, []);
  const details = {};
  if (
    [
      "network",
      "timeout",
      "http",
      "bad_response",
      "browser_error",
      "no_permission",
    ].includes(message.reason)
  )
    details.reason = message.reason;
  if (
    Number.isInteger(message.count) &&
    message.count >= 0 &&
    message.count <= 1000
  )
    details.count = message.count;
  if (
    Number.isInteger(message.statusCode) &&
    message.statusCode >= 100 &&
    message.statusCode <= 599
  )
    details.statusCode = message.statusCode;
  await recordDiagnostic(settings, message.action, details);
  if (message.action !== "disconnect") return;
  const batch = await diagnosticBatch(settings);
  if (!batch?.length) return;
  const events = batch.map(({ id, event }) => ({ id, ...event }));
  const result = await extensionRequest(
    settings,
    "pulse",
    { claim: false, events },
    AbortSignal.timeout(1500),
  );
  if (result?.capabilities)
    await updateDiagnostics(
      settings,
      result.diagnostics === true,
      result.diagnosticsAccepted ? batch : [],
    );
}

startBackgroundConnection(resolveAssignment);
startPageAccess();

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.channel !== channel || message.version !== protocolVersion)
    return false;
  if (message.type === "history.check")
    void checkPageHistory(sender, message.addresses).then(reply, () =>
      reply(null),
    );
  else if (message.type === "diagnostic")
    void acceptDiagnostic(message, sender).then(
      () => reply(true),
      () => reply(false),
    );
  else
    void accept(message, sender).then(reply, () =>
      reply({ status: "disconnected" }),
    );
  return true;
});
