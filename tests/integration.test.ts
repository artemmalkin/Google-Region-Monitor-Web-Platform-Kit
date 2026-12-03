import { testCollector } from "./collector-cases";
import { collectionQueue } from "../packages/core/src/tasks";
import { testMonitoring } from "./monitoring-cases";
import { testAccessPhase } from "./access-cases";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Queue, QueueEvents } from "bullmq";
import Redis from "ioredis";
import { makeApp } from "../apps/api/src/app";
import { importCatalog, readCatalog } from "../packages/core/src/catalog";
import { readApiConfig } from "../packages/core/src/config";
import { createDatabase } from "../packages/core/src/connections";
import {
  bootstrapAdmin,
  tokenHash,
  viewProfiles,
} from "../packages/core/src/identity";
import {
  maintenanceQueue,
  pruneSessions,
} from "../packages/core/src/maintenance";

const sampleLogin = {
  email: "integration@example.test",
  displayName: "Тестовый администратор",
  password: "example-password-for-tests",
};

async function waitReady(base: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      if (
        (await fetch(base + "/ready", { signal: AbortSignal.timeout(1000) })).ok
      )
        return;
    } catch {
      // The service may still be starting.
    }
    await delay(250);
  }
  throw new Error("Readiness timed out");
}

test("PostgreSQL import, login, API permissions and Redis-backed worker", async (t) => {
  assert.equal(
    process.env.GRM_INTEGRATION_TESTS,
    "1",
    "Use an isolated integration database and Redis",
  );
  const config = readApiConfig();
  const origin = new URL(config.APP_BASE_URL).origin;
  const database = createDatabase(config.DATABASE_URL);
  t.after(() => database.$disconnect());
  assert.equal(
    await database.user.count(),
    0,
    "Integration requires a fresh database",
  );
  assert.equal(
    await database.profile.count(),
    0,
    "Integration requires an empty catalog",
  );

  await t.test(
    "migrated catalog matches every input field, survives retries and keeps revisions",
    async () => {
      const source = await readCatalog();
      const counts = await importCatalog(database, source);
      assert.deepEqual(counts, {
        profiles: 19,
        queryGroups: 78,
        queries: 84,
        groupedQueries: 84,
        created: 19,
        revised: 0,
      });
      const retry = await importCatalog(database, source);
      assert.equal(retry.created + retry.revised, 0);
      const snapshots = await database.profileRevision.findMany();
      assert.equal(snapshots.length, 19);
      for (const entry of source.profiles) {
        assert.deepEqual(
          snapshots.find((r) => r.profileId === entry.id)?.configJson,
          entry,
        );
      }

      const [first, ...others] = source.profiles;
      const updated = { ...first, name: first.name + " (обновлено)" };
      await assert.rejects(
        importCatalog(database, {
          ...source,
          profiles: [updated, { ...others[0], allowedDomains: 17 }],
        }),
      );
      assert.equal(await database.profileRevision.count(), 19);
      const [{ revised: firstResult }, { revised: secondResult }] =
        await Promise.all([
          importCatalog(database, {
            ...source,
            profiles: [updated, ...others],
          }),
          importCatalog(database, {
            ...source,
            profiles: [updated, ...others],
          }),
        ]);
      assert.equal(firstResult + secondResult, 1);
      assert.equal(await database.profileRevision.count(), 20);
      assert.equal(await database.profile.count(), 19);
      assert.equal(
        await database.profile
          .findUnique({ where: { id: first.id } })
          .then((p) => p?.currentRevision),
        2,
      );
      assert.deepEqual(
        await database.profileRevision
          .findUnique({
            where: { profileId_revision: { profileId: first.id, revision: 1 } },
          })
          .then((r) => r?.configJson),
        first,
      );
    },
  );

  const app = await makeApp();
  t.after(() => app.close());
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  const url = (path: string) => base + "/api/v1/" + path;
  const login = (payload: unknown, from = origin) =>
    fetch(url("account/login"), {
      method: "POST",
      headers: { Origin: from, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

  await t.test(
    "service health and generated OpenAPI correspond to live routes",
    async () => {
      assert.equal((await fetch(base + "/health")).status, 200);
      await waitReady(base);
      const response = await fetch(base + "/api/docs-json");
      assert.equal(response.status, 200);
      const contract = await response.json();
      assert.ok(contract.paths["/api/v1/account/login"].post);
      assert.ok(contract.paths["/api/v1/profiles/{id}"].get);
    },
  );

  await t.test(
    "private catalog, bootstrap, signed-in browsing, overrides, blocked accounts and logout",
    async () => {
      assert.equal((await fetch(url("profiles"))).status, 401);
      assert.equal((await login(sampleLogin)).status, 400);
      const credentials = {
        email: sampleLogin.email,
        password: sampleLogin.password,
      };
      assert.equal((await login(credentials)).status, 401);
      assert.equal(
        (await login(credentials, "https://another.example")).status,
        403,
      );

      const creatorResults = await Promise.allSettled([
        bootstrapAdmin(database, sampleLogin),
        bootstrapAdmin(database, sampleLogin),
      ]);
      const result = creatorResults.find((item) => item.status === "fulfilled");
      assert.ok(
        result && creatorResults.some((item) => item.status === "rejected"),
      );
      const { id } = result.value;
      assert.equal(await database.permissionGroup.count(), 4);
      assert.equal(
        (await login({ ...credentials, password: "incorrect" })).status,
        401,
      );
      const auth = await login({
        ...credentials,
        email: " INTEGRATION@example.test ",
      });
      assert.equal(auth.status, 200);
      assert.deepEqual(await auth.json(), {
        id,
        email: sampleLogin.email,
        displayName: sampleLogin.displayName,
      });
      const setCookie = auth.headers.get("set-cookie");
      assert.ok(
        setCookie?.includes("HttpOnly") && setCookie.includes("SameSite=Lax"),
      );
      assert.equal(
        setCookie?.includes("; Secure"),
        origin.startsWith("https:"),
      );
      const cookie = (setCookie ?? "").split(";")[0];
      const rawToken = cookie.slice(cookie.indexOf("=") + 1);
      assert.ok(rawToken);
      assert.equal(
        await database.userSession
          .findFirst()
          .then((session) => session?.tokenHash),
        tokenHash(rawToken),
      );
      const authenticated = { headers: { Cookie: cookie } };
      assert.equal((await fetch(url("account/me"), authenticated)).status, 200);
      const profiles = await fetch(url("profiles"), authenticated);
      assert.equal((await profiles.json()).length, 19);
      const profile = await fetch(url("profiles/argentina"), authenticated);
      assert.equal((await profile.json()).config.id, "argentina");

      await database.userPermissionOverride.create({
        data: {
          userId: id,
          permissionKey: viewProfiles,
          scope: "profile:argentina",
          effect: "DENY",
        },
      });
      assert.equal(
        (await fetch(url("profiles/argentina"), authenticated)).status,
        404,
      );
      assert.equal(
        (await fetch(url("profiles"), authenticated).then((r) => r.json()))
          .length,
        18,
      );

      await database.user.update({
        where: { id },
        data: { status: "BLOCKED" },
      });
      assert.equal((await fetch(url("account/me"), authenticated)).status, 401);
      assert.equal((await login(credentials)).status, 401);
      await database.user.update({ where: { id }, data: { status: "ACTIVE" } });

      const exit = await fetch(url("account/logout"), {
        method: "POST",
        headers: { Cookie: cookie, Origin: origin },
      });
      assert.equal(exit.status, 204);
      assert.match(exit.headers.get("set-cookie") ?? "", /Max-Age=0/);
      assert.equal((await fetch(url("account/me"), authenticated)).status, 401);
      assert.ok(
        await database.userSession
          .findFirst()
          .then((session) => session?.revokedAt),
      );
    },
  );

  await testAccessPhase(t, base, origin, database, {
    email: sampleLogin.email,
    password: sampleLogin.password,
  });

  await testMonitoring(t, base, origin, database, config.REDIS_URL, {
    email: sampleLogin.email,
    password: sampleLogin.password,
  });

  await testCollector(t, base, origin, database, config.REDIS_URL, {
    email: sampleLogin.email,
    password: sampleLogin.password,
  });

  await t.test("login rate limit remains enforced", async () => {
    const credentials = {
      email: sampleLogin.email,
      password: sampleLogin.password,
    };
    let limited = false;
    for (let attempt = 0; attempt < 11 && !limited; attempt++) {
      const response = await login({ ...credentials, password: "wrong" });
      limited = response.status === 429;
      if (limited) assert.equal(response.headers.get("retry-after"), "900");
      else assert.equal(response.status, 401);
    }
    assert.ok(limited);
  });

  await t.test(
    "BullMQ worker dispatches real queue entries and removes expired database sessions",
    async () => {
      const healthPort = process.env.GRM_TEST_WORKER_PORT ?? "33091";
      const service = spawn(
        process.execPath,
        ["dist/apps/worker/src/main.js"],
        {
          env: { ...process.env, WORKER_HEALTH_PORT: healthPort },
          stdio: "ignore",
        },
      );
      t.after(() => {
        service.kill();
      });
      await waitReady("http://127.0.0.1:" + healthPort);

      const connection = new Redis(config.REDIS_URL, {
        maxRetriesPerRequest: null,
      });
      const queue = new Queue(maintenanceQueue, { connection });
      const collection = new Queue(collectionQueue, { connection });
      const events = new QueueEvents(maintenanceQueue, { connection });
      t.after(async () => {
        await events.close();
        await queue.close();
        await collection.close();
        connection.disconnect();
      });
      const pending = await database.task.findFirstOrThrow({
        where: { status: "QUEUED" },
        orderBy: { createdAt: "asc" },
      });
      let dispatched = await collection.getJob(pending.id + "-1");
      for (let attempt = 0; !dispatched && attempt < 30; attempt++) {
        await delay(250);
        dispatched = await collection.getJob(pending.id + "-1");
      }
      assert.equal(dispatched?.data.taskId, pending.id);
      assert.equal(await collection.getGlobalConcurrency(), 2);
      const user = await database.user.findFirstOrThrow();
      const session = await database.userSession.create({
        data: {
          userId: user.id,
          tokenHash: randomUUID(),
          expiresAt: new Date(0),
        },
      });
      await events.waitUntilReady();
      assert.ok(await queue.getJobScheduler(pruneSessions));
      const job = await queue.add(pruneSessions, {});
      await job.waitUntilFinished(events, 5000);
      assert.equal(
        await database.userSession.findUnique({ where: { id: session.id } }),
        null,
      );
    },
  );
});
