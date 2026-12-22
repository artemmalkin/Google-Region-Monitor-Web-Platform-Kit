import type { Prisma } from "@prisma/client";
import { dailyMailId } from "../../../packages/core/src/daily-mail";
import { readGotoPolicy } from "../../../packages/core/src/goto-policy";
import { mediaSettingsId } from "../../../packages/core/src/media-regionality";
import { maintenanceTickKey } from "../../../packages/core/src/operations";
import { activeStatuses } from "../../../packages/core/src/tasks";
import { paging, pageResult } from "./pagination";
import type { Runtime } from "./runtime";

export async function systemActivity({ database: db, redis }: Runtime) {
  const now = new Date();
  const [
    schedules,
    next,
    goto,
    links,
    media,
    mediaCounts,
    providers,
    mail,
    cleanup,
  ] = await Promise.all([
    db.profileSchedule.groupBy({ by: ["policy"], _count: { _all: true } }),
    db.profileSchedule.findMany({
      where: { policy: "CUSTOM", nextRunAt: { not: null } },
      take: 8,
      orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        timezone: true,
        nextRunAt: true,
        lastRunAt: true,
        lastStartedAt: true,
        lastSuccessAt: true,
        lastError: true,
        profile: { select: { name: true, visibility: true } },
      },
    }),
    readGotoPolicy(db),
    db.$queryRaw<
      {
        resolved: number;
        inProgress: number;
        waiting: number;
        backingOff: number;
      }[]
    >`
      SELECT count(*) FILTER (WHERE target IS NOT NULL)::int AS resolved,
        count(*) FILTER (WHERE target IS NULL AND "leaseUntil" > now())::int AS "inProgress",
        count(*) FILTER (WHERE target IS NULL AND ("leaseUntil" IS NULL OR "leaseUntil" <= now()) AND "readyAt" <= now())::int AS waiting,
        count(*) FILTER (WHERE target IS NULL AND ("leaseUntil" IS NULL OR "leaseUntil" <= now()) AND "readyAt" > now())::int AS "backingOff"
      FROM "GotoResolution"
    `,
    db.mediaSettings.findUnique({
      where: { id: mediaSettingsId },
      select: { enabled: true, automatic: true },
    }),
    db.$queryRaw<
      { known: number; pending: number; inProgress: number; errors: number }[]
    >`
      SELECT count(*) FILTER (WHERE country IS NOT NULL)::int AS known,
        count(*) FILTER (WHERE "dueAt" IS NOT NULL)::int AS pending,
        (SELECT count(*)::int FROM "MediaDomainClaim" WHERE "expiresAt" > now()) AS "inProgress",
        count(*) FILTER (WHERE "lastError" IS NOT NULL)::int AS errors
      FROM "MediaDomain"
    `,
    db.mediaProvider.findMany({
      orderBy: [{ priority: "asc" }, { name: "asc" }],
      take: 25,
      select: {
        id: true,
        name: true,
        enabled: true,
        lastError: true,
        nextAt: true,
        lease: true,
      },
    }),
    db.dailyMailSettings.findUnique({
      where: { id: dailyMailId },
      select: {
        enabled: true,
        intervalSeconds: true,
        lastCheckedAt: true,
        lastError: true,
      },
    }),
    redis.get(maintenanceTickKey).catch(() => null),
  ]);
  return {
    at: now.toISOString(),
    schedules: {
      counts: Object.fromEntries(
        schedules.map(({ policy, _count }) => [policy, _count._all]),
      ),
      next: next.map(({ profile, ...row }) => ({
        ...row,
        name: profile
          ? profile.visibility === "SHARED"
            ? profile.name
            : "Личный профиль"
          : "Общее расписание",
      })),
    },
    goto: { mode: goto.mode, ...links[0] },
    media: {
      enabled: media?.enabled ?? false,
      automatic: media?.automatic ?? false,
      ...mediaCounts[0],
      providers: providers.map(({ lease, ...provider }) => ({
        ...provider,
        inProgress: Boolean(lease && +provider.nextAt > +now),
      })),
    },
    mail,
    cleanup,
  };
}

export async function systemTasks(
  db: Runtime["database"],
  mode: "active" | "recent" | "errors",
  offset: number,
) {
  const filter: Prisma.TaskWhereInput =
    mode === "active"
      ? { status: { in: activeStatuses } }
      : mode === "errors"
        ? { status: { in: ["FAILED", "COMPLETED_WITH_WARNINGS"] } }
        : { status: { notIn: activeStatuses } };
  const rows = await db.task.findMany({
    where: filter,
    orderBy:
      mode === "active"
        ? [{ priority: "asc" }, { readyAt: "asc" }, { id: "asc" }]
        : [{ finishedAt: "desc" }, { id: "desc" }],
    ...paging(offset),
    select: {
      id: true,
      type: true,
      status: true,
      createdAt: true,
      startedAt: true,
      readyAt: true,
      finishedAt: true,
      attemptNo: true,
      errorCode: true,
      profile: { select: { name: true, visibility: true } },
      dispatch: { select: { deliveredAt: true } },
    },
  });
  const grouped = rows.length
    ? await db.collectionOperation.groupBy({
        by: ["taskId", "status"],
        where: { taskId: { in: rows.map(({ id }) => id) } },
        _count: { _all: true },
      })
    : [];
  const counts = new Map<string, Record<string, number>>();
  for (const { taskId, status, _count } of grouped) {
    const current = counts.get(taskId) ?? {};
    current[status] = _count._all;
    counts.set(taskId, current);
  }
  return pageResult(
    rows.map(({ profile, ...row }) => ({
      ...row,
      profile:
        profile.visibility === "SHARED" ? profile.name : "Личный профиль",
      operations: counts.get(row.id) ?? {},
    })),
    offset,
  );
}

export async function systemTaskDetails(
  db: Runtime["database"],
  id: string,
  offset: number,
) {
  const [task, operations, events, attempts] = await Promise.all([
    db.task.findUnique({ where: { id }, select: { id: true } }),
    db.collectionOperation.findMany({
      where: { taskId: id },
      ...paging(offset),
      orderBy: { position: "asc" },
      select: {
        position: true,
        status: true,
        submissions: true,
        nextActionAt: true,
        errorCode: true,
      },
    }),
    db.taskEvent.findMany({
      where: { taskId: id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 12,
      select: { id: true, status: true, action: true, createdAt: true },
    }),
    db.taskAttempt.findMany({
      where: { taskId: id },
      orderBy: { number: "desc" },
      take: 8,
      select: {
        number: true,
        status: true,
        startedAt: true,
        finishedAt: true,
        errorCode: true,
      },
    }),
  ]);
  return task
    ? { operations: pageResult(operations, offset), events, attempts }
    : null;
}
