import type { Prisma } from "@prisma/client";
import { renderReport, type Compilation } from "./report";

export function latestGlobalReport(
  tx: Prisma.TransactionClient,
  profileId: string,
) {
  return tx.reportVersion.findFirst({
    where: {
      report: { key: "profile:" + profileId },
      status: { in: ["SUCCESS", "PARTIAL"] },
    },
    orderBy: { version: "desc" },
    select: { id: true },
  });
}

// Call with the version locked when changing content and its polling cursor.
export function updateAugmentedReport(
  tx: Prisma.TransactionClient,
  version: { id: string; rendererVersion: string | null },
  content: Compilation,
  extra: Pick<
    Prisma.ReportVersionUpdateInput,
    "gotoIndexed" | "routingPending"
  > = {},
) {
  return tx.reportVersion.update({
    where: { id: version.id },
    data: {
      content: content as Prisma.InputJsonObject,
      summary: content.summary,
      gotoRevision: { increment: 1 },
      ...(version.rendererVersion && { html: renderReport(content) }),
      ...extra,
    },
  });
}

export async function lockedGlobalReport(
  tx: Prisma.TransactionClient,
  profileId: string,
) {
  const [version] = await tx.$queryRaw<
    {
      id: string;
      content: Prisma.JsonValue;
      generatedAt: Date;
      rendererVersion: string | null;
    }[]
  >`
    SELECT v.id, v.content, v."generatedAt", v."rendererVersion"
    FROM "ReportVersion" v JOIN "Report" r ON r.id = v."reportId"
    WHERE r.key = ${"profile:" + profileId} AND v.status IN ('SUCCESS', 'PARTIAL')
    ORDER BY v.version DESC LIMIT 1 FOR UPDATE OF v
  `;
  return version;
}
