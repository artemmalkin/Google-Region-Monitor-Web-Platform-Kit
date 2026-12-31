import { Prisma, type PrismaClient } from "@prisma/client";
import { setImmediate as yieldToWorker } from "node:timers/promises";
import { rssKeywordsInput } from "../rss/settings";
import { isRenderedReport, type Compilation } from "./report";
import { augmentationData } from "./report-augmentation";
import { rerankSavedEntries } from "./report-keywords";
import { object } from "./results";

async function rerank(
  report: Compilation,
  keywords: string[],
  signal?: AbortSignal,
) {
  const { importantKeywords = [], ...content } = report;
  if (JSON.stringify(importantKeywords) === JSON.stringify(keywords))
    return null;

  // The debug rows retain the collection order before any keyword boosts.
  const rows = report.debugLinks ?? [];
  const positions = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    const url = row.url ?? row.redirectUrl;
    if (url && !row.filterReason && !positions.has(url))
      positions.set(url, index);
  }
  const position = (entry: (typeof report.entries)[number]) =>
    positions.get(entry.url ?? entry.redirectUrl ?? "") ?? rows.length;
  const baseEntries = positions.size
    ? [...report.entries].sort((a, b) => position(a) - position(b))
    : report.entries;

  const entries = await rerankSavedEntries(
    baseEntries,
    keywords,
    {
      ...report.options,
      resultLangs: report.options.resultLanguageFilter,
    },
    async () => {
      signal?.throwIfAborted();
      await yieldToWorker();
    },
  );
  return {
    ...content,
    entries,
    ...(keywords.length && { importantKeywords: keywords }),
  };
}

export async function rerankNextGlobalReport(
  db: PrismaClient,
  secret: string,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  const pending = await db.reportRankingUpdate.findFirst({
    orderBy: [{ queuedAt: "asc" }, { profileId: "asc" }],
  });
  if (!pending) return;
  const { profileId, beforeVersion, generation } = pending;
  const [profile] = await db.$queryRaw<{ config: Prisma.JsonValue }[]>`
    SELECT r."configJson" AS config FROM "Profile" p
    JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
    WHERE p.id = ${profileId} AND p."deletedAt" IS NULL
  `;
  const version =
    profile &&
    (await db.reportVersion.findFirst({
      where: {
        report: { key: "profile:" + profileId },
        status: { in: ["SUCCESS", "PARTIAL"] },
        content: { not: Prisma.DbNull },
        ...(beforeVersion !== null && { version: { lt: beforeVersion } }),
      },
      orderBy: { version: "desc" },
      select: {
        id: true,
        version: true,
        content: true,
        gotoRevision: true,
        rendererVersion: true,
      },
    }));
  const current =
    rssKeywordsInput.safeParse(object(profile?.config).importantKeywords)
      .data ?? [];
  const keywords = secret
    ? current.map((keyword) => keyword.replaceAll(secret, "[скрыто]"))
    : current;
  const content =
    version && isRenderedReport(version.content)
      ? await rerank(version.content, keywords, signal)
      : null;
  if (signal?.aborted) return;
  const data = version && content ? augmentationData(version, content) : null;

  await db.$transaction(async (tx) => {
    const [active] = await tx.$queryRaw<{ profileId: string }[]>`
      SELECT "profileId" FROM "ReportRankingUpdate" WHERE "profileId" = ${profileId}
        AND generation = ${generation} AND "beforeVersion" IS NOT DISTINCT FROM ${beforeVersion}::int
      FOR UPDATE
    `;
    if (!active) return;
    if (!version) {
      await tx.reportRankingUpdate.delete({ where: { profileId } });
      return;
    }
    const saved =
      data &&
      (await tx.reportVersion.updateMany({
        where: { id: version.id, gotoRevision: version.gotoRevision },
        data,
      }));
    // A report changed by GOTO or a supplement gets another pass with the newer revision.
    await tx.reportRankingUpdate.update({
      where: { profileId },
      data: {
        queuedAt: new Date(),
        ...((!saved || saved.count) && { beforeVersion: version.version }),
      },
    });
  });
}
