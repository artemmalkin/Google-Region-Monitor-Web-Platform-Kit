import { Controller, Get, Req, UseGuards } from "@nestjs/common";
import { ApiCookieAuth } from "@nestjs/swagger";
import { readFile, statfs } from "node:fs/promises";
import { z } from "zod";
import {
  schedulerTickKey,
  workerHeartbeatKey,
  workerJobKey,
} from "../../../packages/core/src/operations";
import { readAccess } from "./access";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const backupMarker = z.strictObject({
  status: z.enum(["ok", "failed"]),
  at: z.iso.datetime(),
});

async function lastBackup() {
  try {
    const path = "/var/lib/grm-operations/";
    const readMarker = async (name: string) =>
      backupMarker.parse(JSON.parse(await readFile(path + name, "utf8")));
    const [attempt, success] = await Promise.allSettled([
      readMarker("backup.json"),
      readMarker("backup-success.json"),
    ]);
    return {
      attempt: attempt.status === "fulfilled" ? attempt.value : null,
      success: success.status === "fulfilled" ? success.value.at : null,
    };
  } catch {
    return { attempt: null, success: null };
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
