import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkTabHistory, historyKey } from "../history.js";

test("history hashes a normalized exact page and sends only the hash to the configured site", async () => {
  const website = "https://monitor.example.com";
  const canonical = "https://news.example.org/article?section=world";
  const url =
    "https://news.example.org/article?utm_source=feed&section=world#top";
  const key = createHash("sha256").update(canonical).digest("hex");
  assert.equal(await historyKey(url), key);
  assert.notEqual(
    await historyKey("https://news.example.org/other?section=world"),
    key,
  );
  assert.equal(await historyKey("http://127.0.0.1/admin"), null);

  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ website, historyToken: "fixture-history-token" }),
      },
    },
  };
  const fetchCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    fetchCalls.push(String(target));
    assert.equal(options.headers.Authorization, "Bearer fixture-history-token");
    assert.equal(options.credentials, "omit");
    return Response.json({ matched: true });
  };
  try {
    assert.deepEqual(
      await checkTabHistory({ tab: { url, incognito: true }, frameId: 0 }),
      { matched: false },
    );
    assert.deepEqual(await checkTabHistory({ tab: { url }, frameId: 1 }), {
      matched: false,
    });
    assert.deepEqual(await checkTabHistory({ tab: { url }, frameId: 0 }), {
      matched: true,
    });
    assert.deepEqual(fetchCalls, [
      website + "/api/v1/companion/v1/history/lookup?key=" + key,
    ]);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.chrome;
  }
});
