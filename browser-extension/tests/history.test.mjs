import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkPageHistory, historyKey } from "../history.js";

test("history batches normalized hashes and attaches the filenames to the corresponding URLs", async () => {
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

  const other = "https://news.example.org/unlisted";
  const token = "grm_" + "h".repeat(43);
  const fileNames = ["Отчёт.docx", "Мониторинг.docx"];
  globalThis.chrome = {
    permissions: { contains: async () => true },
    storage: {
      local: {
        get: async () => ({
          website,
          historyToken: token,
          historyEnabled: false,
        }),
      },
    },
  };
  const fetchCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    fetchCalls.push(String(target));
    assert.equal(options.headers.Authorization, "Bearer " + token);
    assert.equal(options.credentials, "omit");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), {
      keys: [key, await historyKey(other)],
    });
    return Response.json({ matches: [{ key, fileNames }] });
  };
  try {
    assert.deepEqual(
      await checkPageHistory({ tab: { url, incognito: true }, frameId: 0 }, [
        url,
      ]),
      null,
    );
    assert.equal(
      await checkPageHistory({ tab: { url }, frameId: 1 }, [url]),
      null,
    );
    const reportUrl = website + "/?report=fixture";
    const report = {
      tab: { url: reportUrl },
      frameId: 0,
      origin: website,
    };
    assert.deepEqual(
      await checkPageHistory(report, [reportUrl, url, other, canonical]),
      { fileNames: [null, fileNames, null, fileNames] },
    );
    const sender = { tab: { url }, frameId: 0, origin: new URL(url).origin };
    assert.deepEqual(await checkPageHistory(sender, [url, other, canonical]), {
      fileNames: [fileNames, null, fileNames],
    });
    assert.deepEqual(await checkPageHistory(sender, [url]), {
      fileNames: [fileNames],
    });
    assert.deepEqual(fetchCalls, [
      website + "/api/v1/companion/v1/history/lookup",
    ]);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.chrome;
  }
});
