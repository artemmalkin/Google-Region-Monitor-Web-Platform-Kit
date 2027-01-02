import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fetchRssJob } from "../rss.js";

const job = {
  id: "id", leaseId: "lease", url: "https://news.example.org/feed",
  etag: '"etag"', timeoutMs: 2000, maxBytes: 65536,
};

test("RSS extension fetch is anonymous, bounded and returns source byte counts", async () => {
  const xml = "<rss><channel>Notícias</channel></rss>";
  const result = await fetchRssJob(job, new AbortController().signal, async (url, options) => {
    assert.equal(url.href, job.url);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.targetAddressSpace, "public");
    assert.equal(options.headers["if-none-match"], '"etag"');
    return new Response(xml, { headers: { "content-length": "32", "content-type": "application/rss+xml" } });
  });
  assert.equal(Buffer.from(result.body, "base64").toString("utf8"), xml);
  assert.equal(result.responseBytes, 32);
  assert.equal(result.status, 200);

  const large = await fetchRssJob({ ...job, maxBytes: 5 }, new AbortController().signal, async () => new Response(xml));
  assert.equal(large.status, null);
  assert.equal(large.body, "");
  assert.equal(large.responseBytes, Buffer.byteLength(xml));
});

test("RSS extension refuses private-style URLs and preserves Retry-After", async () => {
  const signal = new AbortController().signal;
  for (const url of ["https://127.0.0.1/feed", "https://feed.internal/rss", "http://news.example.org/feed", "https://news.example.org/feed?token=hidden"]) {
    const result = await fetchRssJob({ ...job, url }, signal, async () => assert.fail("Invalid address was used"));
    assert.equal(result.status, null);
  }
  const busy = await fetchRssJob(job, signal, async () => new Response("pause", { status: 429, headers: { "retry-after": "60" } }));
  assert.equal(busy.status, 429);
  assert.equal(busy.retryAfter, "60");
  assert.equal(busy.body, "");
});

test("RSS extension accepts the public Google News search parameters", async () => {
  const url = "https://news.google.com/rss/search?q=site:163.com+when:7d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans";
  const signal = new AbortController().signal;
  const feed = await fetchRssJob({ ...job, url }, signal, async (address) => {
    assert.equal(address.href, url);
    return new Response("<rss><channel/></rss>");
  });
  assert.equal(feed.status, 200);
  for (const invalid of [
    url + "&token=hidden",
    url + "&q=second",
    url.replace("news.google.com", "news.google.com.example.org"),
    url.replace("/rss/search", "/redirect"),
  ]) {
    const result = await fetchRssJob({ ...job, url: invalid }, signal, async () =>
      assert.fail("Unapproved address was used"),
    );
    assert.equal(result.status, null);
  }
});

test("Google News accepts numeric locales and retries one transient 503", async () => {
  const url = "https://news.google.com/rss/search?q=site:te1.com.br+when:30d&hl=pt-BR&gl=BR&ceid=BR:pt-419";
  const signal = new AbortController().signal;
  let attempts = 0;
  const result = await fetchRssJob({ ...job, url }, signal, async (address) => {
    assert.equal(address.href, url);
    attempts++;
    return attempts === 1
      ? new Response("", { status: 503 })
      : new Response("<rss><channel/></rss>");
  });
  assert.equal(attempts, 2);
  assert.equal(result.status, 200);

  attempts = 0;
  const busy = await fetchRssJob({ ...job, url }, signal, async () => {
    attempts++;
    return new Response("", { status: 503, headers: { "Retry-After": "120" } });
  });
  assert.equal(attempts, 1);
  assert.equal(busy.status, 503);
  assert.equal(busy.retryAfter, "120");
});

test("Google News distinguishes a download timeout from a redirect", async () => {
  const slowJob = {
    ...job,
    url: "https://news.google.com/rss/search?q=site%3Abdnews24.com&hl=en-US&gl=US&ceid=US%3Aen",
    timeoutMs: 100,
    failureDetails: true,
  };
  const signal = new AbortController().signal;
  const timeout = await fetchRssJob(slowJob, signal, async (_url, options) => {
    await delay(500, undefined, { signal: options.signal });
    assert.fail("The download should have been canceled");
  });
  assert.equal(timeout.status, null);
  assert.deepEqual(timeout.failure, { reason: "timeout", timeoutMs: 100 });

  const redirected = await fetchRssJob(slowJob, signal, async (_url, options) => {
    assert.equal(options.redirect, "manual");
    return new Response(null, {
      status: 302,
      headers: { Location: "https://example.org/" },
    });
  });
  assert.equal(redirected.status, null);
  assert.deepEqual(redirected.failure, { reason: "redirect", timeoutMs: 100 });
});

test("RSS reports the native error only for the extension's own Google News request", async (t) => {
  let observed;
  const origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  const original = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: { getURL: () => origin + "/" },
      webRequest: { onErrorOccurred: {
        addListener(callback, filter) {
          assert.deepEqual(filter.urls, ["https://news.google.com/rss/search*"]);
          observed = callback;
        },
      } },
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "chrome", original);
    else delete globalThis.chrome;
  });
  const { fetchRssJob: fetchInChrome } = await import("../rss.js?observe-network");
  const googleJob = {
    ...job,
    url: "https://news.google.com/rss/search?q=site%3Aepw.in+when%3A1d&hl=hi&gl=IN&ceid=IN%3Ahi",
    timeoutMs: 18_000,
    failureDetails: true,
  };
  const result = await fetchInChrome(googleJob, new AbortController().signal, async (url) => {
    observed({ url: url.href, initiator: origin, tabId: -1, error: "net::ERR_CONNECTION_RESET" });
    observed({ url: url.href, initiator: "https://example.org", tabId: 1, error: "net::ERR_ABORTED" });
    throw new TypeError("Failed to fetch");
  });
  assert.deepEqual(result.failure, {
    reason: "network",
    timeoutMs: 18_000,
    networkCode: "net::ERR_CONNECTION_RESET",
  });
});
