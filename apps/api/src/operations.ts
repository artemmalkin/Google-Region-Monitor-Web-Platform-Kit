import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth } from "@nestjs/swagger";
import { readFile, statfs } from "node:fs/promises";
import { z } from "zod";
import {
  schedulerTickKey,
  workerHeartbeatKey,
  workerJobKey,
} from "../../../packages/core/src/operations";
import { readAccess } from "./access";
import { input, uuid } from "./inputs";
import { optionalOffset } from "./pagination";
import {
  systemActivity,
  systemTaskDetails,
  systemTasks,
} from "./system-activity";
import { systemResources } from "./system-resources";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const backupMarker = z.strictObject({
  status: z.enum(["ok", "failed", "running"]),
  at: z.iso.datetime(),
});

async function lastBackup() {
  try {
    const path = "/var/lib/grm-operations/";
    const readMarker = async (name: string) =>
      backupMarker.parse(JSON.parse(await readFile(path + name, "utf8")));
    const [attempt, success, started] = await Promise.allSettled([
      readMarker("backup.json"),
      readMarker("backup-success.json"),
      readMarker("backup-started.json"),
    ]);
    return {
      attempt: attempt.status === "fulfilled" ? attempt.value : null,
      success: success.status === "fulfilled" ? success.value.at : null,
      started: started.status === "fulfilled" ? started.value.at : null,
    };
  } catch {
    return { attempt: null, success: null, started: null };
  }
}

function time(value: string | null) {
  return value && z.iso.datetime().safeParse(value).success ? value : null;
}

@Controller("admin/system")
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class OperationsController {
  constructor(private readonly runtime: Runtime) {}

  private async authorize(request: SessionRequest) {
    const access = await readAccess(
      this.runtime.database,
      request.account.id,
      request.sessionId,
    );
    access.require("admin.system_monitor.view");
  }

  @Get("resources")
  async resources(@Req() request: SessionRequest) {
    await this.authorize(request);
    return systemResources(this.runtime);
  }

  @Get("activity")
  async activity(@Req() request: SessionRequest) {
    await this.authorize(request);
    return systemActivity(this.runtime);
  }

  @Get("tasks")
  async tasks(
    @Req() request: SessionRequest,
    @Query("mode") mode?: string,
    @Query("offset") offset?: string,
  ) {
    await this.authorize(request);
    return systemTasks(
      this.runtime.database,
      input(z.enum(["active", "recent", "errors"]), mode ?? "active"),
      optionalOffset(offset) ?? 0,
    );
  }

  @Get("tasks/:id")
  async task(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("offset") offset?: string,
  ) {
    await this.authorize(request);
    const task = await systemTaskDetails(
      this.runtime.database,
      input(uuid, id),
      optionalOffset(offset) ?? 0,
    );
    if (!task) throw new NotFoundException();
    return task;
  }

  @Get("load")
  async load(
    @Req() request: SessionRequest,
    @Query("range") range?: string,
    @Query("series") series?: string,
  ) {
    const hourly = input(z.enum(["hour", "day"]), range ?? "day") === "hour";
    const period = hourly ? 60 : 1440;
    const step = hourly ? 1 : 15;
    const database = this.runtime.database;
    const access = await readAccess(
      database,
      request.account.id,
      request.sessionId,
    );
    access.require("admin.system_monitor.view");
    if (
      input(z.enum(["platform", "provider"]), series ?? "platform") ===
      "provider"
    ) {
      return database.$queryRaw<
        { at: Date; queued: number | null; running: number | null }[]
      >`
        WITH settings AS (SELECT ${step}::int * interval '1 minute' AS size,
          TIMESTAMPTZ '2000-01-01 00:00:00+00' AS origin),
        samples AS (
          SELECT generate_series(date_bin(size, now() - ${period}::int * interval '1 minute', origin),
            date_bin(size, now(), origin), size) AS bucket
          FROM settings
        ), measured AS (
          SELECT DISTINCT ON (date_bin(size, at, origin))
            date_bin(size, at, origin) AS bucket, at, queued, running
          FROM "ProviderLoadSample" CROSS JOIN settings
          WHERE at >= now() - ${period}::int * interval '1 minute'
          ORDER BY date_bin(size, at, origin), at DESC
        )
        SELECT COALESCE(m.at, s.bucket) AS at, m.queued, m.running
        FROM samples s LEFT JOIN measured m USING (bucket) ORDER BY s.bucket
      `;
    }
    return database.$queryRaw<{ at: Date; queued: number; running: number }[]>`
      WITH samples AS (
        SELECT generate_series(now() - ${period}::int * interval '1 minute', now(), ${step}::int * interval '1 minute') AS at
      ), timelines AS (
        SELECT e.status, e."createdAt" AS starts,
          lead(e."createdAt") OVER (PARTITION BY e."taskId" ORDER BY e."createdAt", e.id) AS ends
        FROM "TaskEvent" e JOIN "Task" t ON t.id = e."taskId"
        WHERE t."finishedAt" IS NULL OR t."finishedAt" >= now() - ${period}::int * interval '1 minute'
      )
      SELECT s.at,
        count(*) FILTER (WHERE t.status IN ('QUEUED', 'RETRY_SCHEDULED'))::int AS queued,
        count(*) FILTER (WHERE t.status IN ('RUNNING', 'CANCELLING'))::int AS running
      FROM samples s LEFT JOIN timelines t
        ON t.starts <= s.at AND (t.ends IS NULL OR t.ends > s.at)
      GROUP BY s.at ORDER BY s.at
    `;
  }

  @Get()
  async overview(@Req() request: SessionRequest) {
    const { database, redis, config } = this.runtime;
    const access = await readAccess(
      database,
      request.account.id,
      request.sessionId,
    );
    access.require("admin.system_monitor.view");
    const grouping = database.task.groupBy({
      by: ["status"],
      _count: { _all: true },
    });
    const [db, metrics, volume, backup] = await Promise.allSettled([
      database.$transaction([
        grouping,
        database.task.findFirst({
          where: { status: { in: ["QUEUED", "WAITING", "RETRY_SCHEDULED"] } },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
        database.collectionOperation.findFirst({
          where: {
            errorCode: { in: ["PROVIDER_AUTH_OR_BALANCE", "GOOGLE_BLOCKED"] },
          },
          orderBy: { nextActionAt: "desc" },
          select: { errorCode: true, nextActionAt: true },
        }),
      ]),
      redis.mget(workerHeartbeatKey, schedulerTickKey, workerJobKey),
      statfs("/"),
      lastBackup(),
    ]);
    const metricsData = metrics.status === "fulfilled" ? metrics.value : [];
    const [counts, oldest, providerIssue] =
      db.status === "fulfilled" ? db.value : [];
    return {
      database: db.status === "fulfilled",
      redis: metrics.status === "fulfilled",
      workerHeartbeat: time(metricsData[0] ?? null),
      schedulerTick: time(metricsData[1] ?? null),
      lastJob: time(metricsData[2] ?? null),
      counts: counts
        ? Object.fromEntries(
            counts.map(({ status, _count }) => [status, _count._all]),
          )
        : null,
      oldestQueuedAt: oldest?.createdAt ?? null,
      provider: {
        enabled: config.COLLECTION_ENABLED,
        lastIssue: providerIssue ?? null,
      },
      diskFreeBytes:
        volume.status === "fulfilled"
          ? volume.value.bavail * volume.value.bsize
          : null,
      backup: backup.status === "fulfilled" ? backup.value : null,
    };
  }
}
