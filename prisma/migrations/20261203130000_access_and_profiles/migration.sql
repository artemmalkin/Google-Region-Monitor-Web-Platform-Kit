-- AlterTable
ALTER TABLE "ProfileRevision" ADD COLUMN     "baseRevision" INTEGER,
ADD COLUMN     "createdById" UUID,
ADD COLUMN     "publishedAt" TIMESTAMPTZ(3),
ALTER COLUMN "catalogVersion" DROP NOT NULL;

-- CreateTable
CREATE TABLE "Invitation" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Invitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditEvent" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "action" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Invitation_tokenHash_key" ON "Invitation"("tokenHash");

-- CreateIndex
CREATE INDEX "Invitation_userId_idx" ON "Invitation"("userId");

-- CreateIndex
CREATE INDEX "AuditEvent_createdAt_id_idx" ON "AuditEvent"("createdAt", "id");

-- AddForeignKey
ALTER TABLE "ProfileRevision" ADD CONSTRAINT "ProfileRevision_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Preserve existing published catalog history.
UPDATE "ProfileRevision" SET "publishedAt" = "createdAt" WHERE "catalogVersion" IS NOT NULL;

CREATE UNIQUE INDEX "PermissionGroup_system_key" ON "PermissionGroup" ("isSystem") WHERE "isSystem";
CREATE UNIQUE INDEX "Invitation_open_user_key" ON "Invitation" ("userId") WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;

INSERT INTO "Permission" ("key", "description", "category") VALUES
  ('profiles.create_custom', 'Создание личных профилей', 'profiles'),
  ('profiles.edit_custom', 'Изменение личных профилей', 'profiles'),
  ('profiles.manage_standard', 'Управление стандартными профилями', 'profiles'),
  ('admin.profiles.manage', 'Управление профилями и их видимостью', 'admin'),
  ('admin.users.manage', 'Управление учётными записями', 'admin'),
  ('admin.groups.manage', 'Управление группами', 'admin'),
  ('admin.permissions.manage', 'Управление персональными правами', 'admin'),
  ('admin.logs.view', 'Просмотр журнала действий', 'admin')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", true
FROM "PermissionGroup" g
CROSS JOIN "Permission" p
WHERE g."name" IN ('Admin', 'Premium', 'Standard', 'Super Admin')
  AND (
    g."isSystem"
    OR p."key" IN ('profiles.create_custom', 'profiles.edit_custom')
    OR (
      g."name" = 'Admin'
      AND p."key" IN ('profiles.manage_standard', 'admin.profiles.manage', 'admin.users.manage', 'admin.logs.view')
    )
  )
ON CONFLICT ("groupId", "permissionKey") DO NOTHING;
