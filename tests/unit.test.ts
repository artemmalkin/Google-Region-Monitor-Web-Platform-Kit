import "./rss-unit";
import "./collector-unit";
import assert from "node:assert/strict";
import test from "node:test";
import { readCatalog, validateCatalog } from "../packages/core/src/catalog";
import { readApiConfig } from "../packages/core/src/config";
import {
  hashPassword,
  normalizeEmail,
  permits,
  verifyPassword,
} from "../packages/core/src/identity";

import { createRelevanceModel } from "../packages/core/src/collection/report-relevance";

test("DOCX relevance rewards a matching headline above an annotation mentioning the same topic", () => {
  const relevant = {
    title: "Reactores nucleares para Bolivia",
    snippet: "Cooperación científica industrial",
  };
  const unrelated = { title: "Resultados de fútbol", snippet: "" };
  const score = createRelevanceModel([
    relevant,
    { title: "巴西核能合作计划", snippet: "" },
  ]);
  assert.ok(
    score(relevant, false) >
      score({ ...unrelated, snippet: relevant.title }, false),
  );
  assert.ok(score({ title: "巴西核能合作新计划", snippet: "" }, false) > 0);
  assert.equal(score(unrelated, false), 0);
  assert.ok(score(unrelated, true) > score(relevant, false));
  assert.equal(createRelevanceModel([])(relevant, false), 0);
});

test("bundled catalog keeps 19 stable IDs, 78 query groups and both sets of 84 queries", async () => {
  const { profiles } = await readCatalog();
  assert.equal(profiles.length, 19);
  assert.deepEqual(
    profiles.map((profile) => profile.id),
    [
      "argentina",
      "bangladesh",
      "bolivia",
      "brazil",
      "vietnam",
      "india",
      "indoneziya",
      "kitai",
      "cuba",
      "malaysia",
      "mexico",
      "myanmar",
      "paraguay",
      "thailand",
      "philippines",
      "chile",
      "sri-lanka",
      "south-korea",
      "japan",
    ],
  );
  assert.equal(profiles.flatMap((p) => p.queryGroups ?? []).length, 78);
  assert.equal(profiles.flatMap((p) => p.queries ?? []).length, 84);
  assert.equal(
    profiles.flatMap((p) => p.queryGroups ?? []).flatMap((g) => g.queries)
      .length,
    84,
  );
  assert.equal(
    profiles.find((p) => p.id === "mexico")?.interfaceLang,
    "es-419",
  );
});

test("validation rejects duplicate IDs and malformed domain filters", async () => {
  const catalog = await readCatalog();
  const first = catalog.profiles[0];
  await assert.rejects(
    validateCatalog({ ...catalog, profiles: [first, first] }),
    /Duplicate profile ID/,
  );
  await assert.rejects(
    validateCatalog({
      ...catalog,
      profiles: [{ ...first, allowedDomains: "example.com" }],
    }),
    /allowedDomains/,
  );
  await assert.rejects(
    validateCatalog({
      ...catalog,
      profiles: [{ ...first, excludedDomains: ["example.com", "example.com"] }],
    }),
    /excludedDomains/,
  );
});

test("configuration requires a valid origin, rejects nonlocal HTTP and omits secrets from errors", () => {
  const env = {
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    REDIS_URL: "redis://localhost:6379",
    APP_BASE_URL: "http://localhost:8080",
  };
  assert.equal(readApiConfig(env).SESSION_HOURS, 24);
  assert.equal(
    readApiConfig({ ...env, APP_BASE_URL: "https://monitor.example" })
      .APP_BASE_URL,
    "https://monitor.example",
  );
  for (const address of [
    "http://monitor.example",
    "https://monitor.example/path",
    "https://user:pass@monitor.example",
  ]) {
    assert.throws(
      () => readApiConfig({ ...env, APP_BASE_URL: address }),
      /^Error: Invalid environment variables: APP_BASE_URL$/,
    );
  }
  assert.throws(
    () => readApiConfig({ ...env, DATABASE_URL: "secret" }),
    /^Error: Invalid environment variables: DATABASE_URL$/,
  );
});

test("profile access defaults to deny and explicit deny takes priority at every matching scope", () => {
  const allow = { effect: "ALLOW", scope: "profile:argentina" } as const;
  const deny = { effect: "DENY", scope: "global" } as const;
  assert.equal(permits(false, [], "profile:argentina"), false);
  assert.equal(permits(true, [], "profile:argentina"), true);
  assert.equal(permits(false, [allow], "profile:argentina"), true);
  assert.equal(permits(false, [allow], "profile:japan"), false);
  assert.equal(permits(true, [allow, deny], "profile:argentina"), false);
  assert.equal(
    permits(
      true,
      [{ ...deny, scope: "profile:argentina" }],
      "profile:argentina",
    ),
    false,
  );
});

test("passwords use distinct salted hashes and verify without retaining plaintext", async () => {
  const password = "test-only sample password";
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.notEqual(first, second);
  assert.ok(!first.includes(password));
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword("different", first), false);
  assert.equal(await verifyPassword(password, null), false);
  assert.equal(normalizeEmail(" ADMIN@Example.com "), "admin@example.com");
});

test("schedule respects Amsterdam DST and daily windows across midnight", async () => {
  const { nextSchedule } =
    await import("../packages/core/src/schedule-rules.js");
  const rule = {
    kind: "CRON" as const,
    cron: "0 9 * * *",
    intervalMins: null,
    timezone: "Europe/Amsterdam",
    windowStart: null,
    windowEnd: null,
    activeFrom: null,
    activeUntil: null,
  };
  assert.equal(
    nextSchedule(rule, new Date("2026-03-27T23:00:00Z"))?.toISOString(),
    "2026-03-28T08:00:00.000Z",
  );
  assert.equal(
    nextSchedule(rule, new Date("2026-03-28T23:00:00Z"))?.toISOString(),
    "2026-03-29T07:00:00.000Z",
  );
  assert.equal(
    nextSchedule(
      {
        ...rule,
        kind: "INTERVAL",
        cron: null,
        intervalMins: 30,
        timezone: "UTC",
        windowStart: "22:00",
        windowEnd: "03:00",
      },
      new Date("2026-12-03T02:30:00Z"),
    )?.toISOString(),
    "2026-12-03T22:00:00.000Z",
  );
});

test("schedule choices round-trip common rules and preserve advanced cron", async () => {
  const { dailyCron, readRhythm } =
    await import("../apps/web/src/schedule-ui-rules.js");
  const rule = { kind: "CRON", cron: "15 9 * * 1,3,7", intervalMins: null };
  const existing = readRhythm(rule);
  assert.equal(existing.rhythm, "days");
  assert.equal(existing.time, "09:15");
  assert.deepEqual(existing.days, ["1", "3", "0"]);
  assert.equal(
    dailyCron("days", existing.time, existing.days),
    "15 9 * * 1,3,0",
  );
  assert.equal(
    readRhythm({ ...rule, cron: "15 9 * * 1-5" }).rhythm,
    "weekdays",
  );
  assert.equal(readRhythm({ ...rule, cron: "0 9 1 * *" }).rhythm, "advanced");
  assert.equal(
    readRhythm({ ...rule, kind: "INTERVAL", intervalMins: 180 }).unit,
    60,
  );
});

test("relative schedule dates follow the local calendar across daylight saving and year boundaries", async () => {
  const { scheduleOptions, scheduledGenerationOptions } =
    await import("../packages/core/src/schedule-rules.js");
  const { yesterdayTodayPeriod, yesterdayTodayRange } =
    await import("../packages/core/src/search-url.js");
  const options = scheduleOptions.parse({ period: yesterdayTodayPeriod });
  const first = scheduledGenerationOptions(
    options,
    new Date("2026-03-09T04:10:00Z"),
    "America/New_York",
  );
  const second = scheduledGenerationOptions(
    options,
    new Date("2026-03-10T04:10:00Z"),
    "America/New_York",
  );
  assert.equal(first.period, "custom");
  assert.deepEqual(first.dateRange, { from: "2026-03-08", to: "2026-03-09" });
  assert.deepEqual(second.dateRange, { from: "2026-03-09", to: "2026-03-10" });
  assert.deepEqual(
    yesterdayTodayRange(new Date("2026-12-31T15:10:00Z"), "Asia/Tokyo"),
    { from: "2026-12-31", to: "2027-01-01" },
  );
  assert.equal(
    scheduleOptions.safeParse({ ...options, dateRange: first.dateRange })
      .success,
    false,
  );
});

test("generation options normalize equivalent selections and preserve profile filters", async () => {
  const { generationOptions, normalizedOptions, prepareGeneration } =
    await import("../packages/core/src/generation.js");
  const options = normalizedOptions(
    generationOptions.parse({
      mode: "2captcha_scrape",
      searchType: "news",
      withAi: true,
      groupIds: ["b", "b"],
    }),
  );
  const config = prepareGeneration(
    {
      region: "MX",
      excludedDomains: ["test.example"],
      queryGroups: [
        { id: "a", name: "One", queries: ["one"] },
        { id: "b", name: "Two", queries: ["two"] },
      ],
    },
    options,
  );
  assert.deepEqual(config.queries, [{ text: "two", groupId: "b" }]);
  assert.deepEqual(config.excludedDomains, ["test.example"]);
  assert.deepEqual(config.groupIds, ["b"]);
  assert.equal(config.searchType, "web");
  assert.equal(config.withAi, false);
});
