import {
  connectionKeys,
  connectionSettings,
  startBackgroundConnection,
} from "./connection.js";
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
let busy = false;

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

function readLocation(url) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let finished = false;
    let grace;
    const timeout = setTimeout(() => finish(null), 5000);
    function finish(location) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(grace);
      requests.delete(url);
      controller.abort();
      resolve(location);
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
      .then((response) => response.headers.get("location"))
      .catch(() => null)
      .then((location) => {
        if (finished) return;
        if (location) finish(location);
        else grace = setTimeout(() => finish(null), 350);
      });
  });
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
  const target = await resolveAssignment(message.url);
  return target === undefined ? { status: "busy" } : { status: "done", target };
}

async function resolveAssignment(url) {
  if (busy) return undefined;
  busy = true;
  try {
    return await resolveGoto(url, readLocation);
  } finally {
    busy = false;
  }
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
  else
    void accept(message, sender).then(reply, () =>
      reply({ status: "disconnected" }),
    );
  return true;
});
