import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  defaultImportantKeywordColor,
  keywordColorPattern,
} from "./text-marks";
import { taskLock } from "./tasks";

export const reportPolicyInput = z.strictObject({
  reportDays: z.number().int().min(1).max(3650).nullable(),
  visitDays: z.number().int().min(1).max(3650),
  highlightKeywords: z.boolean().optional(),
  relevanceEnabled: z.boolean().optional(),
  importantKeywordColor: z
    .string()
    .regex(keywordColorPattern)
    .toLowerCase()
    .optional(),
});

export function dayCutoff(days: number, now = Date.now()) {
  return new Date(now - days * 86_400_000);
}

export async function readReportPolicy(db: Prisma.TransactionClient) {
  return (
    (await db.reportPolicy.findUnique({
      where: { id: "reports" },
      select: {
        reportDays: true,
        visitDays: true,
        highlightKeywords: true,
        relevanceEnabled: true,
        importantKeywordColor: true,
      },
    })) ?? {
      reportDays: null,
      visitDays: 30,
      highlightKeywords: true,
      relevanceEnabled: false,
      importantKeywordColor: defaultImportantKeywordColor,
    }
  );
}

/** Call inside the same task lock used when allocating report versions. */
export async function deleteReportVersions(
  tx: Prisma.TransactionClient,
  ids: string[],
) {
  if (!ids.length) return 0;
  const pointers = await tx.report.findMany({
    where: { latestSuccessfulVersionId: { in: ids } },
    select: { id: true },
  });
  for (const { id } of pointers) {
    const next = await tx.reportVersion.findFirst({
      where: { reportId: id, status: "SUCCESS", id: { notIn: ids } },
      orderBy: { version: "desc" },
      select: { id: true },
    });
    await tx.report.update({
      where: { id },
      data: { latestSuccessfulVersionId: next?.id ?? null },
    });
  }
  const tasks = await tx.reportVersion.findMany({
    where: { id: { in: ids } },
    select: { taskId: true },
  });
  await tx.collectionOperation.updateMany({
    where: {
      taskId: { in: tasks.map(({ taskId }) => taskId) },
      result: { not: Prisma.DbNull },
    },
    data: { result: Prisma.DbNull },
  });
  return (await tx.reportVersion.deleteMany({ where: { id: { in: ids } } }))
    .count;
}

export async function pruneExpiredReports(db: PrismaClient, now = Date.now()) {
  return db.$transaction(async (tx) => {
    await taskLock(tx);
    const { reportDays } = await readReportPolicy(tx);
    if (reportDays === null) return 0;
    const versions = await tx.reportVersion.findMany({
      where: { generatedAt: { lt: dayCutoff(reportDays, now) } },
      orderBy: [{ generatedAt: "asc" }, { id: "asc" }],
      take: 100,
      select: { id: true },
    });
    return deleteReportVersions(
      tx,
      versions.map(({ id }) => id),
    );
  });
}
