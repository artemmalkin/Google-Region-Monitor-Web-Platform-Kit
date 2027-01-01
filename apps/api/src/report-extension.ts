import { ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import manifest from "../../../browser-extension/manifest.json";

export const requiredReportExtensionVersion = manifest.version;
export const reportExtensionErrorCode = "REPORT_EXTENSION_REQUIRED";
const onlineMilliseconds = 90_000;

export class ReportExtensionRequired extends ForbiddenException {
  constructor() {
    super(reportExtensionErrorCode);
  }
}

export async function readReportExtension(
  db: Prisma.TransactionClient,
  userId: string,
  scopes: string[],
) {
  const now = new Date();
  const recent = scopes.length
    ? await db.companionBrowser.findMany({
        where: {
          clientId: { not: "legacy" },
          lastSeenAt: { gte: new Date(+now - onlineMilliseconds) },
          token: {
            userId,
            revokedAt: null,
            expiresAt: { gt: now },
            scopes: { hasSome: scopes },
          },
        },
        select: { version: true },
      })
    : [];
  return {
    version: requiredReportExtensionVersion,
    status: !scopes.length
      ? ("permission" as const)
      : recent.some(({ version }) => version === requiredReportExtensionVersion)
        ? ("connected" as const)
        : recent.length
          ? ("outdated" as const)
          : ("offline" as const),
  };
}
