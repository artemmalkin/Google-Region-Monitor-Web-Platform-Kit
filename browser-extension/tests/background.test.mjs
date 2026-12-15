import assert from "node:assert/strict";
import test from "node:test";

test("the extension accepts only the chosen origin and observes its own manual Google requests", async () => {
  const origin = "chrome-extension://test-companion";
  const callbacks = {};
  const event = (type) => ({
    addListener: (handler) => {
      callbacks[type] = handler;
    },
  });
  const realFetch = globalThis.fetch;
  globalThis.chrome = {
    runtime: { getURL: () => origin + "/", onMessage: event("message") },
    permissions: { contains: async () => true },
    storage: {
      local: { get: async () => ({ website: "https://monitor.example.com" }) },
    },
    webRequest: {
      onHeadersReceived: event("headers"),
      onBeforeRedirect: event("redirect"),
    },
  };
  const traffic = [];
  globalThis.fetch = async (url, options) => {
    traffic.push(url);
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    callbacks.headers({
      url,
      tabId: 1,
      initiator: "https://unrelated.example.org",
      responseHeaders: [
        { name: "Location", value: "https://unexpected.example.org" },
      ],
    });
    callbacks.headers({
      url,
      tabId: -1,
      initiator: origin,
      responseHeaders: [
        { name: "Location", value: "https://publisher.example.org/story" },
      ],
    });
    return new Response(null);
  };

  try {
    await import("../background.js");
    function send(site, type) {
      return new Promise((resolve) =>
        callbacks.message(
          {
            channel: "grm-companion",
            version: 1,
            type,
            url: "https://www.google.com/goto?url=example",
          },
          { origin: site, frameId: 0, tab: { id: 60 } },
          resolve,
        ),
      );
    }
    assert.deepEqual(await send("https://other.example.com", "goto.resolve"), {
      status: "disconnected",
    });
    assert.deepEqual(await send("https://monitor.example.com", "hello"), {
      status: "ready",
      capabilities: ["goto.resolve"],
      paired: false,
      version: undefined,
    });
    assert.deepEqual(
      await send("https://monitor.example.com", "goto.resolve"),
      {
        status: "done",
        target: "https://publisher.example.org/story",
      },
    );
    assert.deepEqual(traffic, ["https://www.google.com/goto?url=example"]);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.chrome;
  }
});
