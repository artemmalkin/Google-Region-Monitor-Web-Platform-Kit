import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { deliverPending } from "../packages/core/src/task-outbox";
import {
  claimCollection,
  requeueInterruptedCollections,
} from "../packages/core/src/collection/store";
import {
  collectionQueue,
  finishTask,
  startTask,
} from "../packages/core/src/tasks";
import { scheduleDueProfiles } from "../packages/core/src/scheduler";
import { testReportSupplements } from "./report-supplement-cases";
import { testSavedReportRanking } from "./report-ranking-cases";
import {
  yesterdayTodayPeriod,
  yesterdayTodayRange,
} from "../packages/core/src/search-url";

type Login = { email: string; password: string };
type Submission = { taskId: string; deduplicated: boolean };

export async function testMonitoring(
  t: TestContext,
  base: string,
  origin: string,
  db: PrismaClient,
  redisUrl: string,
  root: Login,
) {
  function request(
    path: string,
    method: string,
    cookie: string | undefined,
    body?: unknown,
    key?: string,
  ) {
    return fetch(base + "/api/v1/" + path, {
      method,
      headers: {
        Origin: origin,
        ...(cookie && { Cookie: cookie }),
        ...(key && { "Idempotency-Key": key }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function response<T>(http: Response, status: number): Promise<T> {
    assert.equal(http.status, status);
    return http.json() as Promise<T>;
  }

  async function signIn(login: Login) {
    const http = await request("account/login", "POST", undefined, login);
    assert.equal(http.status, 200);
    const cookie = http.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    return cookie;
  }

  const rootCookie = await signIn(root);
  const viewerCookie = await signIn({
    email: "viewer@example.test",
    password: "example-viewer-password",
  });
  const premium = {
    email: "premium-monitoring@example.test",
    password: "fixture-premium-secret",
  };
  const group = await db.permissionGroup.findUniqueOrThrow({
    where: { name: "Premium" },
  });
  const invite = await response<{ invitationUrl: string }>(
    await request("admin/users", "POST", rootCookie, {
      email: premium.email,
      groupId: group.id,
      displayName: "Premium monitoring test",
    }),
    201,
  );
  const token = new URLSearchParams(
    new URL(invite.invitationUrl).hash.slice(1),
  ).get("invite");
  assert.equal(
    (
      await request("account/invitation/accept", "POST", undefined, {
        token,
        password: premium.password,
      })
    ).status,
    204,
  );
  const premiumCookie = await signIn(premium);
  let taskId = "";
  const endpoint = "profiles/japan/generate";
  const config = { mode: "google_api", maxPages: 2 };

  await t.test(
    "personal generation is isolated across users and equivalent global jobs are deduplicated",
    async () => {
      assert.equal(
        (await request(endpoint, "POST", viewerCookie, config, "viewer-denied"))
          .status,
        403,
      );
      assert.equal(
        (await request(endpoint, "POST", rootCookie, config)).status,
        400,
      );
      assert.equal(
        (
          await request(
            endpoint,
            "POST",
            premiumCookie,
            { ...config, forceRefresh: true },
            "force-denied",
          )
        ).status,
        403,
      );

      const simultaneous = await Promise.all([
        request(endpoint, "POST", premiumCookie, config, "premium-japan-001"),
        request(endpoint, "POST", rootCookie, config, "root-japan-personal"),
      ]);
      const result = await Promise.all(
        simultaneous.map((http) => response<Submission>(http, 202)),
      );
      assert.notEqual(result[0].taskId, result[1].taskId);
      assert.ok(result.every((item) => !item.deduplicated));
      assert.equal(
        (await db.task.findUniqueOrThrow({ where: { id: result[0].taskId } }))
          .type,
        "USER_REPORT",
      );
      assert.equal(
        (await request("tasks/" + result[1].taskId, "GET", premiumCookie))
          .status,
        404,
      );
      await request(
        "tasks/" + result[0].taskId + "/cancel",
        "POST",
        premiumCookie,
      );
      await request(
        "tasks/" + result[1].taskId + "/cancel",
        "POST",
        rootCookie,
      );

      const shared = { ...config, forceRefresh: true };
      const global = await response<Submission>(
        await request(endpoint, "POST", rootCookie, shared, "root-japan-001"),
        202,
      );
      taskId = global.taskId;
      const duplicate = await response<Submission>(
        await request(
          endpoint,
          "POST",
          rootCookie,
          shared,
          "root-japan-duplicate",
        ),
        202,
      );
      assert.equal(duplicate.taskId, taskId);
      assert.equal(duplicate.deduplicated, true);
      assert.equal(await db.taskSubscriber.count({ where: { taskId } }), 1);
      assert.equal(await db.taskDispatch.count({ where: { taskId } }), 1);
      const replay = await response<Submission>(
        await request(
          endpoint,
          "POST",
          premiumCookie,
          config,
          "premium-japan-001",
        ),
        202,
      );
      assert.equal(replay.taskId, result[0].taskId);
      assert.equal(
        (
          await request(
            endpoint,
            "POST",
            premiumCookie,
            { ...config, maxPages: 3 },
            "premium-japan-001",
          )
        ).status,
        409,
      );
      assert.equal(
        (await request("tasks/" + taskId, "GET", viewerCookie)).status,
        404,
      );
      assert.equal(
        (await request("tasks/" + taskId + "/cancel", "POST", premiumCookie))
          .status,
        404,
      );
    },
  );

  await t.test(
    "transactional outbox replays Redis delivery and a job starts once",
    async () => {
      const connection = new Redis(redisUrl);
      const queue = new Queue(collectionQueue, { connection });
      try {
        const now = new Date();
        const delivered = await Promise.all([
          deliverPending(db, queue, now),
          deliverPending(db, queue, now),
        ]);
        assert.equal(delivered[0] + delivered[1], 1);
        const job = await queue.getJob(taskId + "-1");
        assert.ok(job);
        assert.equal(job.priority, 1);
        assert.deepEqual(job.data, { taskId, attempt: 1 });
        // A Redis job can have a hash without a queue state after recovery.
        await connection.zrem(queue.toKey("prioritized"), taskId + "-1");
        assert.equal(await job.getState(), "unknown");
        await deliverPending(db, queue, new Date(now.getTime() + 61_000));
        assert.equal(
          await (await queue.getJob(taskId + "-1"))?.getState(),
          "prioritized",
        );

        const started = await Promise.all([
          startTask(db, taskId, 1),
          startTask(db, taskId, 1),
        ]);
        assert.equal(started.filter(Boolean).length, 1);
        await finishTask(db, taskId, 1, {
          kind: "success",
          content: { fixture: "successful result" },
        });
        assert.equal(await db.taskDispatch.count({ where: { taskId } }), 0);
        assert.equal(await db.taskAttempt.count({ where: { taskId } }), 1);
      } finally {
        await queue.close();
        connection.disconnect();
      }
    },
  );

  await t.test(
    "last successful report survives failure and uncertain paid outcomes do not get retried",
    async () => {
      const make = async (
        label: string,
        options = { ...config, forceRefresh: true },
      ) =>
        (
          await response<Submission>(
            await request(endpoint, "POST", rootCookie, options, label),
            202,
          )
        ).taskId;
      // The successful task stays associated with its original HTTP request.
      assert.equal(await make("root-japan-001"), taskId);
      const retryId = await make("root-japan-002");
      assert.notEqual(retryId, taskId);
      const started = await startTask(db, retryId, 1);
      assert.ok(started);
      const now = new Date();
      const retry = await finishTask(
        db,
        retryId,
        1,
        {
          kind: "failure",
          error: "PROVIDER_UNAVAILABLE",
          safelyRetryable: true,
          retryAfterSeconds: 30,
        },
        now,
      );
      assert.ok(retry);
      assert.equal(retry.status, "RETRY_SCHEDULED");
      assert.ok(retry.readyAt.getTime() >= now.getTime() + 30_000);
      assert.equal(await startTask(db, retryId, 2, now), null);
      assert.ok(await startTask(db, retryId, 2, retry.readyAt));
      await finishTask(
        db,
        retryId,
        2,
        { kind: "failure", error: "PROVIDER_REJECTED" },
        retry.readyAt,
      );
      const reports = await response<{
        latest: { version: number; content: object };
        versions: { status: string }[];
      }>(await request("profiles/japan/report", "GET", viewerCookie), 200);
      assert.equal(reports.latest.version, 1);
      assert.deepEqual(reports.latest.content, {
        fixture: "successful result",
      });
      assert.deepEqual(
        reports.versions.map((row) => row.status),
        ["FAILED", "SUCCESS"],
      );

      const manual = await response<Submission>(
        await request(
          "tasks/" + retryId + "/retry",
          "POST",
          rootCookie,
          undefined,
          "retry-manual-001",
        ),
        202,
      );
      assert.notEqual(manual.taskId, retryId);
      assert.equal(
        (await db.task.findUniqueOrThrow({ where: { id: manual.taskId } }))
          .priority,
        15,
      );
      const manualReplay = await response<Submission>(
        await request(
          "tasks/" + retryId + "/retry",
          "POST",
          rootCookie,
          undefined,
          "retry-manual-001",
        ),
        202,
      );
      assert.equal(manualReplay.taskId, manual.taskId);
      assert.equal(
        (
          await request(
            "tasks/" + manual.taskId + "/cancel",
            "POST",
            rootCookie,
          )
        ).status,
        200,
      );

      const partial = await make("root-japan-partial");
      assert.ok(await startTask(db, partial, 1));
      await finishTask(db, partial, 1, {
        kind: "partial",
        content: { fixture: "incomplete" },
      });
      const versions = await response<{
        latest: { version: number };
        versions: { status: string }[];
      }>(await request("profiles/japan/report", "GET", viewerCookie), 200);
      assert.equal(versions.latest.version, 1);
      assert.deepEqual(
        versions.versions.map((row) => row.status),
        ["PARTIAL", "FAILED", "SUCCESS"],
      );

      const wait = await make("root-japan-003");
      assert.ok(await startTask(db, wait, 1));
      assert.equal(
        (await finishTask(db, wait, 1, { kind: "unknown" }))?.status,
        "WAITING",
      );
      assert.equal(await db.taskDispatch.count({ where: { taskId: wait } }), 0);
      assert.equal(await make("root-japan-004"), wait);
      assert.equal(
        (await request("tasks/" + wait + "/cancel", "POST", rootCookie)).status,
        200,
      );
      assert.equal(
        (await db.task.findUniqueOrThrow({ where: { id: wait } })).status,
        "CANCELLED",
      );
      const cancelled = await db.task.findUniqueOrThrow({
        where: { id: wait },
      });
      assert.equal(cancelled.errorCode, "PROVIDER_OUTCOME_UNKNOWN");
      assert.equal(cancelled.activeKey, null);
      const duringRun = await make("root-japan-005");
      assert.ok(await claimCollection(db, { taskId: duringRun, attempt: 1 }));
      await db.collectionOperation.createMany({
        data: [
          {
            taskId: duringRun,
            position: 0,
            spec: {},
            status: "PENDING",
            submissions: 1,
          },
          { taskId: duringRun, position: 1, spec: {}, status: "READY" },
        ],
      });
      assert.equal(
        (
          await response<{ status: string }>(
            await request("tasks/" + duringRun + "/cancel", "POST", rootCookie),
            200,
          )
        ).status,
        "CANCELLING",
      );
      await db.collectionOperation.update({
        where: { taskId_position: { taskId: duringRun, position: 0 } },
        data: { status: "UNKNOWN", errorCode: "PROVIDER_OUTCOME_UNKNOWN" },
      });
      await requeueInterruptedCollections(db, new Date(), false);
      const completedCancellation = await db.task.findUniqueOrThrow({
        where: { id: duringRun },
        include: {
          collectionRun: true,
          collections: { orderBy: { position: "asc" } },
        },
      });
      assert.equal(completedCancellation.status, "CANCELLED");
      assert.equal(completedCancellation.errorCode, "PROVIDER_OUTCOME_UNKNOWN");
      assert.equal(completedCancellation.collectionRun, null);
      assert.deepEqual(
        completedCancellation.collections.map(({ status, submissions }) => [
          status,
          submissions,
        ]),
        [
          ["UNKNOWN", 1],
          ["SKIPPED", 0],
        ],
      );

      const finishedOperations = await make("root-japan-cancel-assembly");
      assert.ok(
        await claimCollection(db, { taskId: finishedOperations, attempt: 1 }),
      );
      await db.collectionOperation.create({
        data: {
          taskId: finishedOperations,
          position: 0,
          spec: {},
          result: { stored: true },
          status: "DONE",
          submissions: 1,
        },
      });
      assert.equal(
        (
          await response<{ status: string }>(
            await request(
              "tasks/" + finishedOperations + "/cancel",
              "POST",
              rootCookie,
            ),
            200,
          )
        ).status,
        "CANCELLED",
      );
      const stopped = await db.task.findUniqueOrThrow({
        where: { id: finishedOperations },
        include: {
          collections: true,
          collectionRun: true,
          reportVersion: true,
        },
      });
      assert.equal(stopped.collectionRun, null);
      assert.equal(stopped.reportVersion, null);
      assert.deepEqual(stopped.collections[0]?.result, { stored: true });
    },
  );

  await t.test(
    "global and profile schedules select different targets and do not duplicate an occurrence",
    async () => {
      const body = {
        kind: "INTERVAL",
        intervalMins: 60,
        policy: "CUSTOM",
        timezone: "Pacific/Kiritimati",
        options: { mode: "combined", period: yesterdayTodayPeriod },
      };
      const fixedDates = { from: "2026-12-01", to: "2026-12-04" };
      assert.equal(
        (await request("admin/schedules/global", "PUT", viewerCookie, body))
          .status,
        403,
      );
      const global = await response<{
        settings: { period: string; dateRange?: unknown };
      }>(await request("admin/schedules/global", "PUT", rootCookie, body), 200);
      assert.equal(global.settings.period, yesterdayTodayPeriod);
      assert.equal(global.settings.dateRange, undefined);
      assert.equal(
        (
          await request("admin/schedules/profiles/japan", "PUT", rootCookie, {
            ...body,
            options: {
              mode: "2captcha_scrape",
              period: "custom",
              dateRange: fixedDates,
            },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request("admin/schedules/profiles/mexico", "PUT", rootCookie, {
            ...body,
            policy: "DISABLED",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request("admin/schedules/profiles/india", "PUT", rootCookie, {
            ...body,
            policy: "INHERIT",
          })
        ).status,
        200,
      );

      const now = new Date();
      await db.profileSchedule.updateMany({
        where: { policy: "CUSTOM" },
        data: { nextRunAt: now },
      });
      const [first, second] = await Promise.all([
        scheduleDueProfiles(db, now),
        scheduleDueProfiles(db, now),
      ]);
      assert.equal(first + second, 18);
      assert.equal(await scheduleDueProfiles(db, now), 0);
      assert.equal(
        await db.scheduleRun.count({
          where: { scheduleId: "global", profileId: "japan" },
        }),
        0,
      );
      const inherited = await db.scheduleRun.findFirstOrThrow({
        where: { scheduleId: "global", profileId: "india" },
        include: { task: true },
      });
      assert.equal(inherited.task?.type, "SCHEDULED_REPORT");
      const requested = inherited.task?.requestConfig as {
        period: string;
        dateRange: unknown;
      };
      assert.equal(requested.period, "custom");
      assert.deepEqual(
        requested.dateRange,
        yesterdayTodayRange(now, body.timezone),
      );
      assert.equal(
        await db.scheduleRun.count({ where: { profileId: "mexico" } }),
        0,
      );
      const run = await db.scheduleRun.findFirstOrThrow({
        where: { profileId: "japan" },
        include: { task: true },
      });
      assert.equal(run.task?.type, "SCHEDULED_REPORT");
      assert.equal(
        (run.task?.requestConfig as { mode: string }).mode,
        "2captcha_scrape",
      );
      assert.deepEqual(
        (run.task?.requestConfig as { dateRange: unknown }).dateRange,
        fixedDates,
      );
      const schedule = await db.profileSchedule.findUniqueOrThrow({
        where: { id: "profile:japan" },
      });
      assert.equal(schedule.lastRunAt?.getTime(), now.getTime());
      assert.equal(schedule.nextRunAt?.getTime(), now.getTime() + 3_600_000);
    },
  );

  await t.test(
    "scheduled and manual supplements and important cache hits extend the current global version",
    () =>
      testReportSupplements(
        db,
        (path, method, body, key) =>
          request(path, method, rootCookie, body, key),
        (path, method, body, key) =>
          request(path, method, premiumCookie, body, key),
      ),
  );
  await t.test(
    "publishing important keywords reranks saved global reports and later results from an older revision",
    () =>
      testSavedReportRanking(db, (path, method, body) =>
        request(path, method, rootCookie, body),
      ),
  );
}
