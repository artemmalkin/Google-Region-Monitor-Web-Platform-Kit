import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import {
  permissionKeys,
  type PermissionKey,
} from "../../../packages/core/src/access";
import { permits } from "../../../packages/core/src/identity";
import {
  readReportExtension,
  ReportExtensionRequired,
} from "./report-extension";

export async function readAccess(
  db: Prisma.TransactionClient,
  userId: string,
  sessionId?: string,
  apiTokenId?: string,
) {
  const activeCredential = { revokedAt: null, expiresAt: { gt: new Date() } };
  const account = await db.user.findFirst({
    where: {
      id: userId,
      status: "ACTIVE",
      apiTokens: apiTokenId
        ? {
            some: {
              id: apiTokenId,
              ...activeCredential,
            },
          }
        : undefined,
      sessions: sessionId
        ? {
            some: {
              id: sessionId,
              ...activeCredential,
            },
          }
        : undefined,
    },
    select: {
      reportsRequireExtension: true,
      groupAssignment: {
        select: {
          group: {
            select: {
              name: true,
              isSystem: true,
              isArchived: true,
              permissions: true,
            },
          },
        },
      },
      overrides: { select: { permissionKey: true, scope: true, effect: true } },
    },
  });
  if (!account) throw new UnauthorizedException();
  const { overrides } = account;
  const group = account.groupAssignment?.group;
  const system = Boolean(group?.isSystem && !group.isArchived);

  function permitted(key: PermissionKey, scope = "global") {
    if (
      system &&
      [
        "admin.users.manage",
        "admin.groups.manage",
        "admin.permissions.manage",
      ].includes(key)
    )
      return true;
    const groupAllows = Boolean(
      !group?.isArchived &&
      group?.permissions.some(
        (rule) => rule.permissionKey === key && rule.enabled,
      ),
    );
    return permits(
      groupAllows,
      overrides.filter((rule) => rule.permissionKey === key),
      scope,
    );
  }

  const reportExtension = account.reportsRequireExtension
    ? await readReportExtension(
        db,
        userId,
        (["companion.connect", "daily_links.view"] as const).filter((scope) =>
          permitted(scope),
        ),
      )
    : null;
  const reportsLocked =
    reportExtension !== null && reportExtension.status !== "connected";

  function reportPermission(key: PermissionKey) {
    return key.startsWith("reports.") || key.startsWith("api.reports.");
  }

  function allows(key: PermissionKey, scope = "global") {
    return !(reportsLocked && reportPermission(key)) && permitted(key, scope);
  }

  function requireReportConnection() {
    if (reportsLocked) throw new ReportExtensionRequired();
  }

  return {
    system,
    administrator: Boolean(
      group && !group.isArchived && (system || group.name === "Admin"),
    ),
    allows,
    reportExtension,
    requireReportConnection,
    require(key: PermissionKey, scope = "global") {
      if (!permitted(key, scope)) throw new ForbiddenException();
      if (reportPermission(key)) requireReportConnection();
    },
    permissions: permissionKeys.filter((key) => allows(key)),
    scopedPermissions: [
      ...new Set(
        overrides
          .filter(
            ({ permissionKey, scope }) =>
              scope.startsWith("profile:") &&
              permissionKeys.includes(permissionKey as PermissionKey) &&
              allows(permissionKey as PermissionKey, scope),
          )
          .map(({ permissionKey }) => permissionKey),
      ),
    ],
  };
}

export type Access = Awaited<ReturnType<typeof readAccess>>;
