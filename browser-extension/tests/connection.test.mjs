import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { processCompanion, startBackgroundConnection } from "../connection.js";

const token = "grm_" + "a".repeat(43);
const settings = { website: "https://monitor.example.com", token };
const name = "grm-background-companion";

test("the companion polls and completes a lease using only the scoped bearer key", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    calls.push({ path: url.pathname, body: JSON.parse(options.body) });
    return url.pathname.endsWith("/pulse")
      ? Response.json({
          job: {
            leaseId: "fixture-lease",
            url: "https://www.google.com/goto?url=fixture",
          },
        })
      : new Response(null, { status: 204 });
  };

  try {
    assert.equal(
      await processCompanion(
        settings,
        async (url) => {
          assert.equal(url, "https://www.google.com/goto?url=fixture");
          return "https://news.example.org/article";
        },
        new AbortController().signal,
      ),
      true,
    );
    assert.deepEqual(calls, [
      { path: "/api/v1/companion/v1/extension/pulse", body: { claim: true } },
      {
        path: "/api/v1/companion/v1/extension/complete",
        body: {
          leaseId: "fixture-lease",
          target: "https://news.example.org/article",
        },
      },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("Chromium alarms wake the background companion without an application tab", async () => {
  const listeners = new Map();
  const event = (type) => ({
    addListener: (handler) => {
      listeners.set(type, handler);
    },
  });
  let alarm;
  let pings = 0;
  globalThis.chrome = {
    runtime: {
      onInstalled: event("installation"),
      onStartup: event("startup"),
    },
    storage: {
      local: {
        get: async () => ({ website: settings.website, companionToken: token }),
      },
      onChanged: event("storage"),
    },
    alarms: {
      onAlarm: event("alarm"),
      get: async () => alarm,
      clear: async () => {
        alarm = undefined;
      },
      create: async (created, options) => {
        alarm = { name: created, ...options };
      },
    },
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.ok(url.pathname.endsWith("/pulse"));
    pings++;
    return Response.json({ job: null });
  };
  try {
    startBackgroundConnection(() => assert.fail("There is no assigned job"));
    await setImmediate();
    assert.deepEqual(alarm, { name, periodInMinutes: 0.5 });
    listeners.get("alarm")({ name });
    await setImmediate();
    assert.equal(pings, 1);
    listeners.get("startup")();
    await setImmediate();
    assert.equal(pings, 2);
  } finally {
    globalThis.fetch = original;
    delete globalThis.chrome;
  }
});
