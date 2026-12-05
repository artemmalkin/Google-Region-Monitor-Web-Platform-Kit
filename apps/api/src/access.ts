import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import {
  permissionKeys,
  type PermissionKey,
} from "../../../packages/core/src/access";
import { permits } from "../../../packages/core/src/identity";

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

  function allows(key: PermissionKey, scope = "global") {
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

  return {
    system,
    administrator: Boolean(
      group && !group.isArchived && (system || group.name === "Admin"),
    ),
    allows,
    require(key: PermissionKey, scope = "global") {
      if (!allows(key, scope)) throw new ForbiddenException();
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
