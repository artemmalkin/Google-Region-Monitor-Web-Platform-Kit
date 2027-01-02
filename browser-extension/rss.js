import {
  googleNewsRedirect,
  googleNewsRssSearch,
  isGoogleNewsRssSearch,
  publicRssParameters,
} from "./rss-url.mjs";

const activeGoogleRss = new Map();
const extensionOrigin = globalThis.chrome?.runtime?.getURL?.("")?.replace(/\/$/, "");
const googleRssFilter = { urls: [googleNewsRssSearch + "*"] };
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

function trackedGoogleRequest(details) {
  if (extensionOrigin && details.initiator === extensionOrigin && details.tabId === -1)
    return activeGoogleRss.get(details.url);
}

globalThis.chrome?.webRequest?.onErrorOccurred?.addListener((details) => {
  const active = trackedGoogleRequest(details);
  if (active && /^net::ERR_[A-Z0-9_]{1,60}$/.test(details.error))
    active.networkCode = details.error;
}, googleRssFilter);

globalThis.chrome?.webRequest?.onHeadersReceived?.addListener((details) => {
  const active = trackedGoogleRequest(details);
  if (!active || !redirectStatuses.has(details.statusCode)) return;
  active.location = details.responseHeaders?.find(
    ({ name }) => name.toLowerCase() === "location",
  )?.value;
}, googleRssFilter, ["responseHeaders"]);

function publicSource(address) {
  try {
    const url = new URL(address);
    if (url.protocol !== "https:" || url.port || url.username || url.password)
      return null;
    const host = url.hostname.replace(/\.$/, "");
    const domain = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host) && /[a-z]/i.test(host);
    if (!domain || /(?:^|\.)(?:localhost|local|internal|onion|home\.arpa)$/i.test(host))
      return null;
    if (url.href.length > 4096 || !publicRssParameters(url))
      return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export async function fetchRssJob(job, signal, request = fetch) {
  const result = {
    jobId: job.id,
    leaseId: job.leaseId,
    status: null,
    body: "",
    etag: null,
    lastModified: null,
    contentType: null,
    retryAfter: null,
    links: "",
    responseBytes: 0,
    headerBytes: 0,
  };
  const url = publicSource(job.url);
  if (!url || signal.aborted) return result;
  const googleNews = isGoogleNewsRssSearch(url);
  const maxBytes = Math.min(768 * 1024, Math.max(1, Number(job.maxBytes) || 0));
  const timeoutMs = Math.min(googleNews ? 18000 : 8000, Math.max(100, Number(job.timeoutMs) || 0));
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = AbortSignal.any([signal, timeout]);
  let target = url;
  const trace = googleNews ? {} : null;
  if (trace) activeGoogleRss.set(url.href, trace);
  function fail(reason, networkCode) {
    if (job.failureDetails)
      result.failure = { reason, timeoutMs, ...(networkCode && { networkCode }) };
    return result;
  }
  let reader;
  let received = 0;
  try {
    const accept = "application/rss+xml, application/atom+xml, application/xml, text/xml, application/feed+json, text/html;q=0.8, */*;q=0.2";
    let options = {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: googleNews ? "manual" : "error",
      targetAddressSpace: "public",
      signal: deadline,
      headers: {
        accept,
        ...(job.etag && { "if-none-match": job.etag }),
        ...(job.lastModified && { "if-modified-since": job.lastModified }),
      },
    };
    let response = await request(target, options);
    let retried = false;
    const visited = new Set([target.href]);
    while (googleNews) {
      if (response.status === 503 && !retried && !response.headers.get("retry-after")) {
        retried = true;
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 350));
        if (!deadline.aborted)
          response = await request(target, options).catch(() => response);
        continue;
      }

      const opaque = response.type === "opaqueredirect";
      if (!opaque && !redirectStatuses.has(response.status)) break;
      // Fetch hides Location for an opaque redirect. Chromium exposes it to the
      // extension's read-only headers listener for its own request.
      if (opaque && extensionOrigin && !trace?.location)
        await new Promise((resolve) => setTimeout(resolve, 150));
      deadline.throwIfAborted();
      const next = googleNewsRedirect(
        target,
        response.headers.get("location") ?? trace?.location ?? "",
      );
      await response.body?.cancel().catch(() => undefined);
      if (!next || visited.has(next.href) || visited.size >= 5)
        return fail("redirect");
      if (trace) {
        activeGoogleRss.delete(target.href);
        trace.location = undefined;
        trace.networkCode = undefined;
        activeGoogleRss.set(next.href, trace);
      }
      target = next;
      visited.add(target.href);
      options = { ...options, headers: { accept } };
      response = await request(target, options);
    }
    const h = (name, limit) => response.headers.get(name)?.slice(0, limit) || null;
    for (const [name, value] of response.headers) result.headerBytes += name.length + value.length + 4;
    result.headerBytes = Math.min(result.headerBytes + 34, 65536);
    result.etag = h("etag", 512);
    result.lastModified = h("last-modified", 128);
    result.contentType = h("content-type", 256);
    result.retryAfter = h("retry-after", 128);
    result.links = h("link", 4096) ?? "";
    reader = response.body?.getReader();
    if (response.ok && reader) {
      const blocks = [];
      while (!deadline.aborted) {
        const part = await reader.read();
        if (part.done) break;
        received += part.value.byteLength;
        if (received > maxBytes) return fail("too_large");
        for (let offset = 0; offset < part.value.length; offset += 16384)
          blocks.push(String.fromCharCode(...part.value.subarray(offset, offset + 16384)));
      }
      deadline.throwIfAborted();
      result.body = btoa(blocks.join(""));
    }
    const length = h("content-length", 15);
    result.responseBytes = response.ok && length && /^\d+$/.test(length)
      ? Math.min(Number(length), 16 * 1024 * 1024)
      : received;
    result.status = response.status;
    if (job.reportFinalUrl && target.href !== url.href)
      result.finalUrl = target.href;
  } catch {
    if (timeout.aborted) return fail("timeout");
    // Chromium can report the network code just after the rejected fetch.
    if (job.failureDetails && trace && !trace.networkCode)
      await new Promise((resolve) => setTimeout(resolve, 50));
    return fail("network", trace?.networkCode);
  } finally {
    if (trace && activeGoogleRss.get(target.href) === trace)
      activeGoogleRss.delete(target.href);
    if (result.status === null) result.responseBytes = Math.min(received, 16 * 1024 * 1024);
    await reader?.cancel().catch(() => undefined);
  }
  return result;
}

export function startRssRelay(exchange) {
  let cycle;
  let timer;

  function stop() {
    clearTimeout(timer);
    cycle?.abort();
    cycle = undefined;
  }

  function start(settings, clientId) {
    if (cycle) return;
    const probe = new Request(settings.website, { targetAddressSpace: "public" });
    if (probe.targetAddressSpace !== "public") return;
    const controller = new AbortController();
    cycle = controller;
    let pending;
    async function poll() {
      if (controller.signal.aborted) return;
      let interval = 15000;
      try {
        const result = await exchange(settings, "rss/pulse", {
          clientId, ...(pending && { result: pending }),
        }, controller.signal);
        if (result && !result.enabled) {
          if (cycle === controller) stop();
          return;
        }
        if (result?.enabled) {
          pending = undefined;
          interval = Math.min(6000, Math.max(3000, result.pollMs || 4000));
        }
        if (result?.job && !controller.signal.aborted) {
          pending = await fetchRssJob(result.job, controller.signal);
          if (!controller.signal.aborted) {
            const saved = await exchange(settings, "rss/pulse", { clientId, result: pending }, controller.signal);
            if (saved) pending = undefined;
            if (saved && !saved.enabled) {
              if (cycle === controller) stop();
              return;
            }
          }
        }
      } catch {
        // The same lease may be submitted again after a temporary API connection failure.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), interval);
      }
    }
    void poll();
  }

  return { start, stop };
}
