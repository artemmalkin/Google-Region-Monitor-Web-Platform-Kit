import type { Prisma } from "@prisma/client";

export const permissionCatalog = {
  "profiles.view": "Просмотр профилей",
  "profiles.create_custom": "Создание личных профилей",
  "profiles.edit_custom": "Изменение личных профилей",
  "profiles.manage_standard": "Управление стандартными профилями",
  "admin.profiles.manage": "Управление профилями и их видимостью",
  "admin.users.manage": "Управление учётными записями",
  "admin.groups.manage": "Управление группами",
  "admin.permissions.manage": "Управление персональными правами",
  "admin.logs.view": "Просмотр журнала действий",
} as const;

export type PermissionKey = keyof typeof permissionCatalog;
export const permissionKeys = Object.keys(permissionCatalog) as PermissionKey[];
export const viewProfiles: PermissionKey = "profiles.view";

export function isPrivileged(permission: string) {
  return (
    permission.startsWith("admin.") || permission === "profiles.manage_standard"
  );
}

export const personalProfileKeys: PermissionKey[] = [
  viewProfiles,
  "profiles.create_custom",
  "profiles.edit_custom",
];

export const defaultGroupKeys: Record<string, PermissionKey[]> = {
  "Super Admin": permissionKeys,
  Admin: permissionKeys.filter(
    (key) =>
      key !== "admin.groups.manage" && key !== "admin.permissions.manage",
  ),
  Premium: personalProfileKeys,
  Standard: personalProfileKeys,
};

export async function identityLock(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(190482, 2)`;
}

export async function profileLock(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(190482, 1)`;
}

export function recordAudit(
  tx: Prisma.TransactionClient,
  actorUserId: string,
  action: string,
  targetId: string,
  details?: Prisma.InputJsonObject,
) {
  return tx.auditEvent.create({
    data: { actorUserId, action, targetId, details },
  });
}
