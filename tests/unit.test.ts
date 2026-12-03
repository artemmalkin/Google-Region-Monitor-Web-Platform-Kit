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
