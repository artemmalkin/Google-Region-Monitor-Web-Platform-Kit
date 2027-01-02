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

test("RSS extension leaves Google News URLs for the proxy", async () => {
  const signal = new AbortController().signal;
  for (const url of [
    "https://news.google.com/rss/search?q=site:163.com+when:7d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans",
    "https://news.google.com/rss",
    "https://news.google.com./rss/topics/technology",
  ]) {
    const result = await fetchRssJob({ ...job, url }, signal, async () =>
      assert.fail("Google News must not be fetched in the extension"),
    );
    assert.equal(result.status, null);
  }
});

test("Ordinary RSS extension requests preserve timeout diagnostics", async () => {
  const slowJob = { ...job, timeoutMs: 100, failureDetails: true };
  const signal = new AbortController().signal;
  const timeout = await fetchRssJob(slowJob, signal, async (_url, options) => {
    await delay(500, undefined, { signal: options.signal });
    assert.fail("The download should have been canceled");
  });
  assert.equal(timeout.status, null);
  assert.deepEqual(timeout.failure, { reason: "timeout", timeoutMs: 100 });
});
