import type { Prisma } from "@prisma/client";
import { renderReport, type Compilation } from "./report";

type GlobalReportVersion = {
  id: string;
  content: Prisma.JsonValue;
  generatedAt: Date;
  rendererVersion: string | null;
  gotoRevision: number;
};

export function augmentationData(
  version: Pick<GlobalReportVersion, "rendererVersion">,
  content: Compilation,
) {
  return {
    content: content as Prisma.InputJsonObject,
    summary: content.summary,
    gotoRevision: { increment: 1 },
    ...(version.rendererVersion && { html: renderReport(content) }),
  };
}

// Call under the publication lock after preparing content outside the transaction.
export async function commitAugmentation(
  tx: Prisma.TransactionClient,
  profileId: string,
  base: Pick<GlobalReportVersion, "id" | "gotoRevision">,
  data: Prisma.ReportVersionUpdateManyMutationInput,
) {
  if ((await latestGlobalReport(tx, profileId))?.id !== base.id) return false;
  const saved = await tx.reportVersion.updateMany({
    where: { id: base.id, gotoRevision: base.gotoRevision },
    data,
  });
  return saved.count === 1;
}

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
    select: { id: true, gotoRevision: true },
  });
}

export async function readGlobalReport(
  tx: Prisma.TransactionClient,
  profileId: string,
) {
  const [version] = await tx.$queryRaw<GlobalReportVersion[]>`
    SELECT v.id, v.content, v."generatedAt", v."rendererVersion", v."gotoRevision"
    FROM "ReportVersion" v JOIN "Report" r ON r.id = v."reportId"
    WHERE r.key = ${"profile:" + profileId} AND v.status IN ('SUCCESS', 'PARTIAL')
    ORDER BY v.version DESC LIMIT 1
  `;
  return version;
}
