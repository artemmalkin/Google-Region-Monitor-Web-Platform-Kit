import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient, type TaskType } from "@prisma/client";
import { directLink, gotoKey, gotoLink } from "./collection/links";
import {
  applyGotoDestinations,
  isRenderedReport,
  renderReport,
} from "./collection/report";
import { gotoLock, readGotoPolicy, type GotoPolicy } from "./goto-policy";
import { dayCutoff } from "./report-retention";
import { reportRendererVersion, reportRoutingSources } from "./tasks";

const leaseMs = 30_000;

type ReportState = {
  id: string;
  rendererVersion: string | null;
  gotoIndexed: boolean;
  gotoRevision: number;
  gotoWatchedUntil: Date | null;
};
const reportState = {
  id: true,
  rendererVersion: true,
  gotoIndexed: true,
  gotoRevision: true,
  gotoWatchedUntil: true,
} as const;

export function updateReportGoto(
  db: PrismaClient,
  report: ReportState,
  watch: boolean,
  now = new Date(),
) {
  return synchronizeReportGoto(db, report, watch, false, now);
}

function watchNeedsRenewal(until: Date | null, seconds: number, now: Date) {
  return !until || until.getTime() < now.getTime() + seconds * 500;
}

export async function watchReportGoto(
  db: PrismaClient,
  report: ReportState,
  now = new Date(),
) {
  const { watchSeconds } = await readGotoPolicy(db);
  if (!watchNeedsRenewal(report.gotoWatchedUntil, watchSeconds, now)) return;
  const renewBefore = new Date(now.getTime() + watchSeconds * 500);
  const watchedUntil = new Date(now.getTime() + watchSeconds * 1000);
  // A page can open while the worker is updating the same report.
  await db.$executeRaw`
    WITH requested AS (
      SELECT r.id FROM "ReportVersion" r
      WHERE r.id = ${report.id}::uuid
        AND r.status IN ('SUCCESS', 'PARTIAL')
        AND (r."gotoWatchedUntil" IS NULL OR r."gotoWatchedUntil" < ${renewBefore})
        AND (NOT r."gotoIndexed" OR EXISTS (
          SELECT 1 FROM "ReportGoto" g WHERE g."reportId" = r.id
        ))
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "ReportVersion" r SET "gotoWatchedUntil" = ${watchedUntil}
    FROM requested WHERE r.id = requested.id
  `;
}

async function synchronizeReportGoto(
  db: PrismaClient,
  report: ReportState,
  watch: boolean,
  background: boolean,
  now: Date,
) {
  const index = watch || background;
  const renew =
    watch &&
    (!report.gotoWatchedUntil ||
      watchNeedsRenewal(
        report.gotoWatchedUntil,
        (await readGotoPolicy(db)).watchSeconds,
        now,
      ));
  const hasWork =
    report.gotoIndexed &&
    (await db.reportGoto.findFirst({
      where: {
        reportId: report.id,
        ...(!renew && { resolution: { target: { not: null } } }),
      },
      select: { gotoId: true },
    }));
  if (
    (!index || report.gotoIndexed) &&
    !hasWork &&
    report.rendererVersion !== "html-v1"
  )
    return report.gotoRevision;

  return db.$transaction(
    async (tx) => {
      await gotoLock(tx);
      // The row lock also serializes with manual and timed deletion of reports.
      const [current] = await tx.$queryRaw<
        {
          content: Prisma.JsonValue;
          rendererVersion: string | null;
          gotoIndexed: boolean;
          gotoRevision: number;
          gotoWatchedUntil: Date | null;
          taskType: TaskType;
        }[]
      >`
      SELECT content, "rendererVersion", "gotoIndexed", "gotoRevision", "gotoWatchedUntil",
        t.type AS "taskType"
      FROM "ReportVersion" v JOIN "Task" t ON t.id = v."taskId"
      WHERE v.id = ${report.id}::uuid FOR UPDATE OF v
    `;
      if (!current) return report.gotoRevision;
      if (!isRenderedReport(current.content)) {
        if (!current.gotoIndexed)
          await tx.reportVersion.update({
            where: { id: report.id },
            data: { gotoIndexed: true },
          });
        return current.gotoRevision;
      }

      if (index && !current.gotoIndexed) {
        const urls = new Set<string>();
        for (const { redirectUrl } of current.content.entries) {
          if (typeof redirectUrl !== "string") continue;
          const url = gotoLink(redirectUrl, "https://www.google.com");
          if (url?.href === redirectUrl) urls.add(redirectUrl);
        }
        const jobs = [...urls].map((url) => ({
          id: gotoKey(url),
          url,
        }));
        if (jobs.length) {
          await tx.gotoResolution.createMany({
            data: jobs,
            skipDuplicates: true,
          });
          await tx.reportGoto.createMany({
            data: jobs.map(({ id }) => ({ reportId: report.id, gotoId: id })),
            skipDuplicates: true,
          });
        }
      }

      const completed = await tx.reportGoto.findMany({
        where: { reportId: report.id, resolution: { target: { not: null } } },
        select: {
          gotoId: true,
          resolution: { select: { url: true, target: true } },
        },
      });
      const targets = new Map<string, string>();
      for (const { resolution } of completed)
        if (resolution.target) targets.set(resolution.url, resolution.target);

      const update: Prisma.ReportVersionUpdateInput =
        !current.gotoIndexed && index ? { gotoIndexed: true } : {};
      if (targets.size || current.rendererVersion === "html-v1") {
        const content = applyGotoDestinations(current.content, targets);
        update.gotoRevision = { increment: 1 };
        if (targets.size && reportRoutingSources.includes(current.taskType))
          update.routingPending = true;
        update.content = content as Prisma.InputJsonObject;
        update.summary = content.summary;
        if (current.rendererVersion) {
          update.html = renderReport(content);
          update.rendererVersion = reportRendererVersion;
        }
        if (completed.length)
          await tx.reportGoto.deleteMany({
            where: {
              reportId: report.id,
              gotoId: { in: completed.map(({ gotoId }) => gotoId) },
            },
          });
      }
      const watchSeconds = watch ? (await readGotoPolicy(tx)).watchSeconds : 0;
      if (
        watch &&
        watchNeedsRenewal(current.gotoWatchedUntil, watchSeconds, now)
      ) {
        const pending = await tx.reportGoto.findFirst({
          where: { reportId: report.id },
          select: { gotoId: true },
        });
        update.gotoWatchedUntil = pending
          ? new Date(now.getTime() + watchSeconds * 1000)
          : null;
      } else if (
        (completed.length || (index && !current.gotoIndexed)) &&
        current.gotoWatchedUntil !== null &&
        !(await tx.reportGoto.findFirst({
          where: { reportId: report.id },
          select: { gotoId: true },
        }))
      )
        update.gotoWatchedUntil = null;

      if (!Object.keys(update).length) return current.gotoRevision;
      const result = await tx.reportVersion.update({
        where: { id: report.id },
        data: update,
        select: { gotoRevision: true },
      });
      return result.gotoRevision;
    },
    { timeout: 30_000 },
  );
}

function backgroundScope(
  policy: GotoPolicy,
  watched: Prisma.ReportVersionWhereInput,
  now: Date,
): Prisma.ReportVersionWhereInput {
  return policy.backgroundDays === null
    ? {}
    : {
        OR: [
          watched,
          {
            generatedAt: {
              gte: dayCutoff(policy.backgroundDays, now.getTime()),
            },
          },
        ],
      };
}

export async function processGotoBackground(
  db: PrismaClient,
  now = new Date(),
) {
  const policy = await readGotoPolicy(db);
  const watched = { gotoWatchedUntil: { gt: now } };
  const continuous = policy.mode === "CONTINUOUS";
  const reports = await db.reportVersion.findMany({
    where: {
      status: { in: ["SUCCESS", "PARTIAL"] },
      OR: [
        {
          gotoIndexed: false,
          content: { not: Prisma.DbNull },
          ...(continuous ? backgroundScope(policy, watched, now) : watched),
        },
        {
          gotoEntries: { some: { resolution: { target: { not: null } } } },
          ...(!continuous && watched),
        },
      ],
    },
    orderBy: [
      { gotoWatchedUntil: { sort: "desc", nulls: "last" } },
      { generatedAt: "desc" },
      { id: "desc" },
    ],
    take: 10,
    select: reportState,
  });
  for (const report of reports)
    await synchronizeReportGoto(db, report, false, true, now);
}

type Completion = { leaseId: string; target: string | null };

async function leaseNextGoto(
  tx: Prisma.TransactionClient,
  policy: GotoPolicy,
  userId: string,
  clientKey: string | null,
  now: Date,
) {
  const watched = { gotoWatchedUntil: { gt: now } };
  const next = (report: Prisma.ReportVersionWhereInput) =>
    tx.reportGoto.findFirst({
      where: {
        report,
        resolution: {
          target: null,
          readyAt: { lte: now },
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
        },
      },
      orderBy: [
        { report: { gotoLastServedAt: { sort: "asc", nulls: "first" } } },
        { resolution: { readyAt: "asc" } },
        { reportId: "asc" },
        { gotoId: "asc" },
      ],
      select: { reportId: true, gotoId: true },
    });
  const assignment =
    policy.mode === "WATCHED"
      ? await next(watched)
      : ((policy.preferWatched ? await next(watched) : null) ??
        (await next(backgroundScope(policy, watched, now))));
  if (!assignment) return null;
  const changed = await tx.reportVersion.updateMany({
    where: { id: assignment.reportId },
    data: { gotoLastServedAt: now },
  });
  if (!changed.count) return null;
  const leaseId = randomUUID();
  const { batchSize, parallelism, batchIntervalMs } = policy.flow;
  const batchLeaseMs = Math.max(
    60_000,
    Math.ceil(batchSize / parallelism) * 15_000 + batchIntervalMs + 15_000,
  );
  const { url } = await tx.gotoResolution.update({
    where: { id: assignment.gotoId },
    data: {
      leaseId,
      leasedTo: userId,
      leaseClientKey: clientKey,
      leaseUntil: new Date(
        now.getTime() + (clientKey ? batchLeaseMs : leaseMs),
      ),
    },
    select: { url: true },
  });
  return { leaseId, url };
}

export function claimGoto(db: PrismaClient, userId: string, now = new Date()) {
  return db.$transaction(async (tx) => {
    await gotoLock(tx);
    const policy = await readGotoPolicy(tx);
    if (policy.mode === "PAUSED") return null;
    const leased = await tx.gotoResolution.findMany({
      where: { leasedTo: userId, leaseUntil: { gt: now } },
      select: { leaseClientKey: true },
      take: policy.flow.accountLimit,
    });
    if (
      leased.length >= policy.flow.accountLimit ||
      leased.some((job) => job.leaseClientKey === null)
    )
      return null;
    return leaseNextGoto(tx, policy, userId, null, now);
  });
}

async function saveGotoResult(
  tx: Prisma.TransactionClient,
  userId: string,
  clientKey: string | null,
  { leaseId, target: destination }: Completion,
  now: Date,
) {
  const job = await tx.gotoResolution.findFirst({
    where: {
      leaseId,
      leasedTo: userId,
      leaseClientKey: clientKey,
      leaseUntil: { gt: now },
    },
    select: { id: true, url: true, attempts: true },
  });
  if (!job) return;
  const target = destination && directLink(destination, job.url);
  const attempts = Math.min(4, job.attempts + 1);
  const retry = [15_000, 45_000, 120_000, 3_600_000][attempts - 1];
  await tx.gotoResolution.update({
    where: { id: job.id },
    data: {
      leaseId: null,
      leasedTo: null,
      leaseClientKey: null,
      leaseUntil: null,
      ...(target
        ? { target: target.href, resolvedBy: userId }
        : { attempts, readyAt: new Date(now.getTime() + retry) }),
    },
  });
  return target ? { url: job.url, target: target.href } : undefined;
}

export function completeGoto(
  db: PrismaClient,
  userId: string,
  leaseId: string,
  destination: string | null,
  now = new Date(),
) {
  return db.$transaction(async (tx) => {
    await gotoLock(tx);
    return saveGotoResult(
      tx,
      userId,
      null,
      { leaseId, target: destination },
      now,
    );
  });
}

export function exchangeGotoBatch(
  db: PrismaClient,
  userId: string,
  clientKey: string,
  claim: boolean,
  completions: Completion[],
  now = new Date(),
) {
  return db.$transaction(async (tx) => {
    await gotoLock(tx);
    const policy = await readGotoPolicy(tx);
    const resolved: { url: string; target: string }[] = [];
    const jobs: { leaseId: string; url: string }[] = [];
    for (const result of completions) {
      const saved = await saveGotoResult(tx, userId, clientKey, result, now);
      if (saved) resolved.push(saved);
    }
    if (!claim || policy.mode === "PAUSED")
      return { jobs, resolved, flow: policy.flow };

    const leases = await tx.gotoResolution.findMany({
      where: {
        leasedTo: userId,
        leaseId: { not: null },
        leaseUntil: { gt: now },
      },
      select: { leaseId: true, leaseClientKey: true, url: true },
      orderBy: [{ leaseUntil: "asc" }, { id: "asc" }],
    });
    // Reuse live assignments after an interrupted HTTP response or service worker restart.
    for (const { leaseClientKey, leaseId, url } of leases)
      if (leaseClientKey === clientKey && leaseId) jobs.push({ leaseId, url });
    const available = Math.min(
      policy.flow.batchSize - jobs.length,
      policy.flow.accountLimit - leases.length,
    );
    for (let index = 0; index < available; index++) {
      const job = await leaseNextGoto(tx, policy, userId, clientKey, now);
      if (!job) break;
      jobs.push(job);
    }
    return { jobs, resolved, flow: policy.flow };
  });
}

export function pruneUnusedGoto(db: PrismaClient, now = Date.now()) {
  return db.$transaction(async (tx) => {
    await gotoLock(tx);
    await tx.gotoResolution.deleteMany({
      where: {
        reports: { none: {} },
        updatedAt: { lt: new Date(now - 30 * 86_400_000) },
      },
    });
  });
}
