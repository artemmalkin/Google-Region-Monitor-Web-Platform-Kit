import { createHash, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { directLink, gotoLink } from "./collection/links";
import {
  applyGotoDestinations,
  isRenderedReport,
  renderReport,
} from "./collection/report";

const watchMs = 120_000;
const leaseMs = 30_000;

function lock(tx: Prisma.TransactionClient) {
  return tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(190482, 4)`;
}

type ReportState = {
  id: string;
  gotoIndexed: boolean;
  gotoRevision: number;
  gotoWatchedUntil: Date | null;
};

export async function updateReportGoto(
  db: PrismaClient,
  report: ReportState,
  watch: boolean,
  now = new Date(),
) {
  const refresh =
    watch &&
    (!report.gotoIndexed ||
      (report.gotoWatchedUntil !== null &&
        report.gotoWatchedUntil.getTime() < now.getTime() + watchMs / 2));
  const ready =
    report.gotoIndexed &&
    (await db.reportGoto.findFirst({
      where: { reportId: report.id, resolution: { target: { not: null } } },
      select: { gotoId: true },
    }));
  if (!refresh && !ready) return report.gotoRevision;

  return db.$transaction(
    async (tx) => {
      await lock(tx);
      // The row lock also serializes with manual and timed deletion of reports.
      const [current] = await tx.$queryRaw<
        {
          content: Prisma.JsonValue;
          rendererVersion: string | null;
          gotoIndexed: boolean;
          gotoRevision: number;
          gotoWatchedUntil: Date | null;
        }[]
      >`
      SELECT content, "rendererVersion", "gotoIndexed", "gotoRevision", "gotoWatchedUntil"
      FROM "ReportVersion" WHERE id = ${report.id}::uuid FOR UPDATE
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

      if (watch && !current.gotoIndexed) {
        const urls = new Set<string>();
        for (const { redirectUrl } of current.content.entries) {
          if (typeof redirectUrl !== "string") continue;
          const url = gotoLink(redirectUrl, "https://www.google.com");
          if (url?.href === redirectUrl) urls.add(redirectUrl);
        }
        const jobs = [...urls].map((url) => ({
          id: createHash("sha256").update(url).digest("hex"),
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

      let update: Prisma.ReportVersionUpdateInput = {};
      if (targets.size) {
        const content = applyGotoDestinations(current.content, targets);
        update = {
          gotoRevision: { increment: 1 },
          content: content as Prisma.InputJsonObject,
          summary: content.summary,
          ...(current.rendererVersion && { html: renderReport(content) }),
        };
        await tx.reportGoto.deleteMany({
          where: {
            reportId: report.id,
            gotoId: { in: completed.map(({ gotoId }) => gotoId) },
          },
        });
      }
      if (
        watch &&
        (!current.gotoIndexed ||
          (current.gotoWatchedUntil?.getTime() ?? 0) <
            now.getTime() + watchMs / 2)
      ) {
        const pending = await tx.reportGoto.findFirst({
          where: { reportId: report.id },
          select: { gotoId: true },
        });
        update.gotoIndexed = true;
        // Use a null marker for completed reports so that polling does not write again.
        update.gotoWatchedUntil = pending
          ? new Date(now.getTime() + watchMs)
          : null;
      } else if (
        completed.length &&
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

export function claimGoto(db: PrismaClient, userId: string, now = new Date()) {
  return db.$transaction(async (tx) => {
    await lock(tx);
    const busy = await tx.gotoResolution.findFirst({
      where: { leasedTo: userId, leaseUntil: { gt: now } },
      select: { id: true },
    });
    if (busy) return null;
    const assignment = await tx.reportGoto.findFirst({
      where: {
        report: { gotoWatchedUntil: { gt: now } },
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
    if (!assignment) return null;
    const changed = await tx.reportVersion.updateMany({
      where: { id: assignment.reportId },
      data: { gotoLastServedAt: now },
    });
    if (!changed.count) return null;
    return tx.gotoResolution.update({
      where: { id: assignment.gotoId },
      data: {
        leaseId: randomUUID(),
        leasedTo: userId,
        leaseUntil: new Date(now.getTime() + leaseMs),
      },
      select: { leaseId: true, url: true },
    });
  });
}

export function completeGoto(
  db: PrismaClient,
  userId: string,
  leaseId: string,
  destination: string | null,
  now = new Date(),
) {
  return db.$transaction(async (tx) => {
    await lock(tx);
    const job = await tx.gotoResolution.findFirst({
      where: { leaseId, leasedTo: userId, leaseUntil: { gt: now } },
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
        leaseUntil: null,
        ...(target
          ? { target: target.href, resolvedBy: userId }
          : { attempts, readyAt: new Date(now.getTime() + retry) }),
      },
    });
    return target ? { url: job.url, target: target.href } : undefined;
  });
}

export function pruneUnusedGoto(db: PrismaClient, now = Date.now()) {
  return db.$transaction(async (tx) => {
    await lock(tx);
    await tx.gotoResolution.deleteMany({
      where: {
        reports: { none: {} },
        updatedAt: { lt: new Date(now - 30 * 86_400_000) },
      },
    });
  });
}
