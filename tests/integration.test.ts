import { testDailyLinks } from "./daily-links-cases";
import {
  schedulerTickKey,
  workerHeartbeatKey,
} from "../packages/core/src/operations";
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
import { exportData, importData } from "../packages/core/src/data-transfer";
import {
  decryptTransfer,
  encryptTransfer,
} from "../packages/core/src/transfer-file";
import {
  bootstrapAdmin,
  randomToken,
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

  await t.test(
    "presence keeps separate tabs, ignores stale events and requires a live session and admin permission",
    async () => {
      const owner = await database.user.findUniqueOrThrow({
        where: { email: sampleLogin.email },
      });
      const member = await database.user.findUniqueOrThrow({
        where: { email: "premium-monitoring@example.test" },
      });
      async function signSession(userId: string) {
        const token = randomToken();
        const session = await database.userSession.create({
          data: {
            userId,
            tokenHash: tokenHash(token),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        const cookie =
          (origin.startsWith("https:")
            ? "__Host-grm_session="
            : "grm_session=") + token;
        return { session, cookie };
      }
      const admin = await signSession(owner.id);
      const user = await signSession(member.id);
      function pulse(value: unknown, cookie = user.cookie) {
        return fetch(url("account/presence"), {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(value),
        });
      }
      async function overview(cookie = admin.cookie) {
        return fetch(url("admin/presence"), { headers: { Cookie: cookie } });
      }
      const first = {
        tabId: randomUUID(),
        sequence: 1,
        focused: true,
        active: true,
        page: "catalog",
      };
      const second = { ...first, tabId: randomUUID() };
      assert.equal(
        (await pulse({ ...first, page: "https://example.test/secret" })).status,
        400,
      );
      assert.equal(
        (await pulse({ ...first, url: "https://example.test/secret" })).status,
        400,
      );
      assert.equal((await pulse(first)).status, 204);
      assert.equal((await pulse(second)).status, 204);
      const before = new Date(Date.now() - 12_000);
      await database.presenceTab.update({
        where: {
          sessionId_tabId: { sessionId: user.session.id, tabId: first.tabId },
        },
        data: { pageSince: before },
      });
      assert.equal(
        (await pulse({ ...first, sequence: 2, active: false })).status,
        204,
      );
      assert.equal((await pulse({ ...first, page: "security" })).status, 204);
      assert.equal((await overview(user.cookie)).status, 403);
      assert.equal(
        (await fetch(url("admin/system"), { headers: { Cookie: user.cookie } }))
          .status,
        403,
      );
      const system = await fetch(url("admin/system"), {
        headers: { Cookie: admin.cookie },
      });
      assert.equal(system.status, 200);
      assert.equal((await system.json()).redis, true);
      for (const endpoint of [
        "admin/system/resources",
        "admin/system/activity",
        "admin/system/tasks",
        "admin/rss/status",
      ]) {
        const denied = await fetch(url(endpoint), {
          headers: { Cookie: user.cookie },
        });
        assert.equal(denied.status, 403, endpoint);
      }
      const resourceResponse = await fetch(url("admin/system/resources"), {
        headers: { Cookie: admin.cookie },
      });
      assert.equal(resourceResponse.status, 200);
      const resources = await resourceResponse.json();
      assert.ok(resources.api.rss > 0);
      assert.ok(resources.disk.total > 0);
      const { total, used, free, reserved } = resources.disk;
      assert.ok(Number.isSafeInteger(reserved) && reserved >= 0);
      assert.equal(used + free + reserved, total);
      assert.ok(resources.postgres.total > 0);
      assert.ok(
        resources.postgres.groups.some(
          ({ name }: { name: string }) => name === "rss",
        ),
      );
      assert.ok(resources.redis.used > 0);
      const processResponse = await fetch(url("admin/system/activity"), {
        headers: { Cookie: admin.cookie },
      });
      assert.equal(processResponse.status, 200);
      assert.equal(
        typeof (await processResponse.json()).goto.resolved,
        "number",
      );
      const visible = await (await overview()).json();
      assert.equal(visible.onlineCount, 1);
      const active = visible.accounts.find(
        (account: { id: string }) => account.id === member.id,
      );
      assert.equal(active.status, "online");
      assert.equal(active.tabs.length, 2);
      assert.ok(active.lastVisit);
      const firstTab = active.tabs.find(
        (tab: { tabId: string }) => tab.tabId === first.tabId,
      );
      assert.equal(firstTab.page, "catalog");
      assert.ok(firstTab.pageSeconds >= 12);
      assert.equal(
        (
          await pulse({
            ...first,
            sequence: 3,
            focused: false,
            page: "reports",
          })
        ).status,
        204,
      );
      assert.equal(
        (await pulse({ ...second, sequence: 2, focused: false })).status,
        204,
      );
      const after = await (await overview()).json();
      const idle = after.accounts.find(
        (account: { id: string }) => account.id === member.id,
      );
      assert.equal(idle.status, "idle");
      const moved = idle.tabs.find(
        (tab: { tabId: string }) => tab.tabId === first.tabId,
      );
      assert.equal(moved.page, "reports");
      assert.ok(moved.pageSeconds < 12);
      await database.presenceTab.updateMany({
        where: { sessionId: user.session.id },
        data: { lastSeenAt: new Date(Date.now() - 91_000) },
      });
      const aged = await (await overview()).json();
      assert.equal(
        aged.accounts.find(
          (account: { id: string }) => account.id === member.id,
        ).status,
        "offline",
      );
      await database.userSession.update({
        where: { id: user.session.id },
        data: { revokedAt: new Date() },
      });
      assert.equal((await pulse({ ...first, sequence: 4 })).status, 401);
    },
  );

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
    "BullMQ worker runs internal reports with the paid collector paused and removes expired sessions",
    async () => {
      const healthPort = process.env.GRM_TEST_WORKER_PORT ?? "33091";
      const paid = await database.task.findFirstOrThrow({
        where: { status: "QUEUED", type: { not: "INTERNAL_REPORT" } },
        orderBy: { createdAt: "asc" },
      });
      const user = await database.user.findFirstOrThrow();
      const profile = await database.profile.findUniqueOrThrow({
        where: { id: "chile" },
      });
      const internal = await database.task.create({
        data: {
          type: "INTERNAL_REPORT",
          profileId: profile.id,
          profileRevision: profile.currentRevision,
          initiatedById: user.id,
          dedupeKey: randomUUID(),
          priority: 5,
          requestConfig: {
            queries: [{ text: "Orchid fixture", groupId: null }],
            region: "CL",
            mediaRegionality: false,
          },
          dispatch: { create: { availableAt: new Date() } },
        },
      });
      const service = spawn(
        process.execPath,
        ["dist/apps/worker/src/main.js"],
        {
          env: {
            ...process.env,
            WORKER_HEALTH_PORT: healthPort,
            COLLECTION_ENABLED: "false",
          },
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
      let heartbeat = await connection.get(workerHeartbeatKey);
      for (let attempt = 0; !heartbeat && attempt < 30; attempt++) {
        await delay(250);
        heartbeat = await connection.get(workerHeartbeatKey);
      }
      assert.ok(heartbeat);
      assert.ok(await connection.get(schedulerTickKey));
      assert.ok(await database.providerLoadSample.count());
      const queue = new Queue(maintenanceQueue, { connection });
      const collection = new Queue(collectionQueue, { connection });
      const events = new QueueEvents(maintenanceQueue, { connection });
      t.after(async () => {
        await events.close();
        await queue.close();
        await collection.close();
        connection.disconnect();
      });
      let dispatched = await collection.getJob(internal.id + "-1");
      for (let attempt = 0; !dispatched && attempt < 30; attempt++) {
        await delay(250);
        dispatched = await collection.getJob(internal.id + "-1");
      }
      assert.equal(dispatched?.data.taskId, internal.id);
      const completion = new QueueEvents(collectionQueue, { connection });
      try {
        await completion.waitUntilReady();
        await dispatched!.waitUntilFinished(completion, 10_000);
      } finally {
        await completion.close();
      }
      assert.equal(
        (await database.task.findUniqueOrThrow({ where: { id: internal.id } }))
          .status,
        "COMPLETED",
      );
      assert.equal(
        await database.collectionOperation.count({
          where: { taskId: internal.id },
        }),
        0,
      );
      assert.equal(
        await collection.getJob(paid.id + "-" + (paid.attemptNo + 1)),
        undefined,
      );
      assert.equal(await collection.getGlobalConcurrency(), 2);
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

  await t.test(
    "encrypted profile restore reactivates an older version and dry-run rolls back",
    async () => {
      const id = "argentina";
      const active = await database.profile.findUniqueOrThrow({
        where: { id },
      });
      const data = await exportData(database, ["profiles"]);
      const passphrase = "unique-test-transfer-passphrase";
      const file = await encryptTransfer(data, passphrase);
      assert.ok(!file.includes(Buffer.from(passphrase)));
      await assert.rejects(
        decryptTransfer(file, "incorrect-password"),
        /Проверьте пароль/,
      );
      const snapshot = await decryptTransfer(file, passphrase);
      const newerRevision =
        (
          await database.profileRevision.aggregate({
            where: { profileId: id },
            _max: { revision: true },
          })
        )._max.revision! + 1;
      await database.profile.update({
        where: { id },
        data: {
          currentRevision: newerRevision,
          revisions: {
            create: {
              revision: newerRevision,
              configJson: { name: "later edit" },
              publishedAt: new Date(),
            },
          },
        },
      });
      const currentRevision = async () =>
        (await database.profile.findUniqueOrThrow({ where: { id } }))
          .currentRevision;
      await importData(database, snapshot, ["profiles"], true);
      assert.equal(await currentRevision(), newerRevision);
      await importData(database, snapshot, ["profiles"]);
      assert.equal(await currentRevision(), active.currentRevision);
      assert.ok(
        await database.profileRevision.findUnique({
          where: {
            profileId_revision: { profileId: id, revision: newerRevision },
          },
        }),
      );
    },
  );

  await t.test(
    "browser transfer enforces Super Admin access and checks changes before applying them",
    async () => {
      const owner = await database.user.findUniqueOrThrow({
        where: { email: sampleLogin.email },
      });
      const delegate = await database.user.findFirstOrThrow({
        where: {
          status: "ACTIVE",
          groupAssignment: { group: { isSystem: false } },
        },
      });
      async function cookieFor(userId: string) {
        const token = randomToken();
        await database.userSession.create({
          data: {
            userId,
            tokenHash: tokenHash(token),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        return (
          (origin.startsWith("https:")
            ? "__Host-grm_session="
            : "grm_session=") + token
        );
      }
      const cookie = await cookieFor(owner.id);
      const delegateCookie = await cookieFor(delegate.id);
      const passphrase = "browser-transfer-test-passphrase";
      const download = (
        session: string,
        from = origin,
        sections = ["settings"],
      ) =>
        fetch(url("admin/data-transfer/export"), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: from,
            Cookie: session,
          },
          body: JSON.stringify({ passphrase, sections }),
        });
      assert.equal((await download("")).status, 401);
      assert.equal((await download(delegateCookie)).status, 403);
      assert.equal(
        (await download(cookie, "https://different.example")).status,
        403,
      );

      const retention = await database.reportPolicy.upsert({
        where: { id: "reports" },
        create: {
          id: "reports",
          reportDays: 11,
          visitDays: 21,
          importantKeywordColor: "#2b5577",
        },
        update: {
          reportDays: 11,
          visitDays: 21,
          importantKeywordColor: "#2b5577",
        },
      });
      const exported = await download(cookie);
      assert.equal(exported.status, 200);
      assert.equal(exported.headers.get("cache-control"), "no-store");
      assert.match(
        exported.headers.get("content-disposition") ?? "",
        /^attachment;.*\.grm/,
      );
      const file = await exported.blob();

      function upload(
        session: string,
        mode: string,
        secret = passphrase,
        copy = file,
      ) {
        const form = new FormData();
        form.append("mode", mode);
        form.append("passphrase", secret);
        if (mode !== "inspect") form.append("sections", "settings");
        form.append("file", copy, "backup.grm");
        return fetch(url("admin/data-transfer/import"), {
          method: "POST",
          headers: { Origin: origin, Cookie: session },
          body: form,
        });
      }
      assert.equal((await upload(delegateCookie, "inspect")).status, 403);
      assert.equal(
        (await upload(cookie, "inspect", "wrong-passphrase")).status,
        400,
      );
      const inspection = await upload(cookie, "inspect");
      assert.equal(inspection.status, 200);
      assert.deepEqual((await inspection.json()).available, ["settings"]);
      await database.reportPolicy.update({
        where: { id: retention.id },
        data: { reportDays: 22, importantKeywordColor: "#778899" },
      });
      assert.equal((await upload(cookie, "check")).status, 200);
      assert.equal(
        (
          await database.reportPolicy.findUniqueOrThrow({
            where: { id: retention.id },
          })
        ).reportDays,
        22,
      );
      const imported = await upload(cookie, "apply");
      assert.equal(imported.status, 200);
      assert.deepEqual((await imported.json()).selected, ["settings"]);
      assert.equal(
        (
          await database.reportPolicy.findUniqueOrThrow({
            where: { id: retention.id },
          })
        ).reportDays,
        11,
      );
      assert.equal(
        (
          await database.reportPolicy.findUniqueOrThrow({
            where: { id: retention.id },
          })
        ).importantKeywordColor,
        "#2b5577",
      );
      assert.ok(
        await database.auditEvent.findFirst({
          where: { action: "transfer.import", actorUserId: owner.id },
        }),
      );
    },
  );
  await testDailyLinks(t, base, origin, database, sampleLogin.email);
});
