import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { processCompanion, startBackgroundConnection } from "../connection.js";
import { startPageAccess } from "../permissions.js";
import { diagnosticBatch, recordDiagnostic } from "../diagnostics.js";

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

test("the companion obeys the server concurrency and sends all results in the next pulse", async () => {
  const jobs = Array.from({ length: 4 }, (_, index) => ({
    leaseId: `lease-${index}`,
    url: `https://www.google.com/goto?url=${index}`,
  }));
  const work = {
    clientId: "9af1b7aa-243a-4da9-be8e-070c989e7b5d",
    results: [],
  };
  const calls = [];
  let running = 0;
  let peak = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.ok(url.pathname.endsWith("/pulse"));
    calls.push(JSON.parse(options.body));
    return Response.json({
      jobs: calls.length === 1 ? jobs : [],
      flow: { parallelism: 3, batchIntervalMs: 3500 },
    });
  };
  try {
    const resolve = async (url) => {
      running++;
      peak = Math.max(peak, running);
      await setImmediate();
      running--;
      return "https://news.example.org/" + new URL(url).searchParams.get("url");
    };
    const signal = new AbortController().signal;
    assert.equal(await processCompanion(settings, resolve, signal, work), true);
    assert.equal(peak, 3);
    assert.equal(work.intervalMs, 3500);
    assert.equal(work.results.length, 4);
    assert.equal(
      await processCompanion(settings, resolve, signal, work),
      false,
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].batch.clientId, work.clientId);
    assert.deepEqual(
      calls[1].batch.results,
      jobs.map(({ leaseId }, index) => ({
        leaseId,
        target: "https://news.example.org/" + index,
      })),
    );
    assert.deepEqual(work.results, []);
  } finally {
    globalThis.fetch = original;
  }
});

test("a new extension can fall back to a server with the single-link protocol", async () => {
  const savedFetch = globalThis.fetch;
  const bodies = [];
  const work = {
    clientId: "9af1b7aa-243a-4da9-be8e-070c989e7b5d",
    results: [],
  };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (body.batch) return new Response(null, { status: 400 });
    return url.pathname.endsWith("/pulse")
      ? Response.json({
          job: {
            leaseId: "legacy",
            url: "https://www.google.com/goto?url=legacy",
          },
        })
      : new Response(null, { status: 204 });
  };
  try {
    const signal = new AbortController().signal;
    assert.equal(
      await processCompanion(
        settings,
        async () => "https://example.org/article",
        signal,
        work,
      ),
      true,
    );
    assert.deepEqual(bodies, [
      { claim: true, batch: { clientId: work.clientId, results: [] } },
      { claim: true },
      { leaseId: "legacy", target: "https://example.org/article" },
    ]);
    assert.ok(work.legacyUntil > Date.now());
  } finally {
    globalThis.fetch = savedFetch;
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
  let clientId;
  globalThis.chrome = {
    runtime: {
      onInstalled: event("installation"),
      onStartup: event("startup"),
    },
    permissions: {
      contains: async () => true,
      onAdded: event("grant"),
      onRemoved: event("withdraw"),
    },
    storage: {
      local: {
        get: async () => ({
          website: settings.website,
          companionToken: token,
          grmGotoClientId: clientId,
        }),
        set: async ({ grmGotoClientId }) => {
          clientId = grmGotoClientId;
        },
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
  globalThis.fetch = async (url, options) => {
    assert.ok(url.pathname.endsWith("/pulse"));
    assert.equal(JSON.parse(options.body).batch.clientId, clientId);
    pings++;
    return Response.json({ jobs: [] });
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

test("the permission step preserves the saved connection and restores scripts after reload", async () => {
  const listeners = {};
  const event = (name) => ({
    addListener: (handler) => {
      listeners[name] = handler;
    },
  });
  const saved = {
    website: settings.website,
    companionToken: token,
    historyEnabled: false,
  };
  const scripts = new Map();
  const tabs = [];
  let allowed = false;
  globalThis.chrome = {
    runtime: {
      getURL: (file) => "chrome-extension://fixture/" + file,
      onStartup: event("startup"),
      onInstalled: event("installed"),
    },
    permissions: {
      contains: async ({ origins }) => {
        assert.deepEqual(origins, ["http://*/*", "https://*/*"]);
        return allowed;
      },
      onAdded: event("grant"),
      onRemoved: event("withdraw"),
    },
    scripting: {
      getRegisteredContentScripts: async ({ ids }) =>
        ids.flatMap((id) => (scripts.has(id) ? [scripts.get(id)] : [])),
      registerContentScripts: async (entries) => {
        for (const entry of entries) scripts.set(entry.id, entry);
      },
      updateContentScripts: async (entries) => {
        for (const entry of entries)
          scripts.set(entry.id, { ...scripts.get(entry.id), ...entry });
      },
      unregisterContentScripts: async ({ ids }) => {
        for (const id of ids) scripts.delete(id);
      },
    },
    storage: { local: { get: async () => saved }, onChanged: event("storage") },
    tabs: { create: async (tab) => tabs.push(tab.url) },
  };
  try {
    startPageAccess();
    listeners.installed({ reason: "install" });
    await setImmediate();
    assert.deepEqual(tabs, ["chrome-extension://fixture/popup.html"]);
    assert.equal(scripts.size, 0);

    allowed = true;
    listeners.grant();
    await setImmediate();
    assert.equal(scripts.size, 3);
    assert.deepEqual(scripts.get("grm-daily-link-badge").css, [
      "history-badge.css",
    ]);
    assert.deepEqual(scripts.get("grm-clean-tracking"), {
      id: "grm-clean-tracking",
      matches: ["http://*/*", "https://*/*"],
      js: ["content-runtime.js", "clean-tracking.js"],
      runAt: "document_start",
      allFrames: true,
      persistAcrossSessions: true,
    });

    scripts.get("grm-website").js = ["site-bridge.js"];
    scripts.get("grm-daily-link-badge").js = ["history-badge.js"];
    scripts.get("grm-clean-tracking").js = ["clean-tracking.js"];
    listeners.installed({ reason: "update" });
    await setImmediate();
    assert.equal(scripts.size, 3);
    for (const script of scripts.values())
      assert.equal(script.js[0], "content-runtime.js");
    assert.equal(tabs.length, 1);
    assert.equal(saved.companionToken, token);
    assert.equal(saved.website, settings.website);

    allowed = false;
    listeners.withdraw();
    await setImmediate();
    assert.equal(scripts.size, 0);
    assert.equal(saved.companionToken, token);

    delete saved.companionToken;
    allowed = true;
    listeners.grant();
    await setImmediate();
    assert.deepEqual([...scripts.keys()], ["grm-clean-tracking"]);
  } finally {
    delete globalThis.chrome;
  }
});

test("the companion sends opted-in events after a temporary network failure", async () => {
  const session = {};
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: "0.5.2" }) },
    storage: {
      session: {
        get: async () => structuredClone(session),
        set: async (value) => Object.assign(session, structuredClone(value)),
      },
    },
  };
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_, options) => {
    assert.equal(options.headers["X-GRM-Extension-Version"], "0.5.2");
    calls.push(JSON.parse(options.body));
    if (calls.length === 2) throw new TypeError("Could not reach service");
    return Response.json({
      capabilities: { history: true, goto: true },
      ...(calls.length < 4 && { diagnostics: true }),
      ...(calls.length === 3 && { diagnosticsAccepted: true }),
      job: null,
    });
  };
  const poll = () =>
    processCompanion(
      settings,
      () => assert.fail("Unexpected job"),
      AbortSignal.timeout(6000),
    );
  try {
    await recordDiagnostic(settings, "history", { count: 9 });
    await poll();
    assert.deepEqual(calls[0], { claim: true });
    await recordDiagnostic(settings, "history", { count: 4, matched: 1 });
    await assert.rejects(poll, /Could not reach service/);
    await poll();
    assert.equal(calls[1].events[0].id, calls[2].events[0].id);
    assert.equal(calls[2].events[0].matched, 1);
    assert.equal(calls[2].events[1].reason, "network");
    assert.deepEqual(await diagnosticBatch(settings), []);
    await poll();
    await recordDiagnostic(settings, "history", { count: 1 });
    assert.deepEqual(await diagnosticBatch(settings), []);
  } finally {
    globalThis.fetch = original;
    delete globalThis.chrome;
  }
});
