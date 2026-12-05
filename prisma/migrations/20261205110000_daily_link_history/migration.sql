-- CreateTable
CREATE TABLE "DailyLink" (
    "key" CHAR(64) NOT NULL,
    "url" TEXT NOT NULL,
    "addedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DailyLink_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "DailyLinkPolicy" (
    "id" TEXT NOT NULL,
    "days" INTEGER,

    CONSTRAINT "DailyLinkPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DailyLink_addedAt_idx" ON "DailyLink"("addedAt");

-- Register permissions for sites that already have accounts and groups.
INSERT INTO "Permission" ("key", "description", "category") VALUES
  ('daily_links.view', 'Проверка ссылок из ежедневных отчётов', 'daily_links'),
  ('daily_links.upload', 'Загрузка ежедневных отчётов DOCX', 'daily_links'),
  ('admin.daily_links.manage', 'Очистка базы ссылок и настройка срока хранения', 'admin')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", TRUE
FROM "PermissionGroup" g
CROSS JOIN "Permission" p
WHERE (p."key" IN ('daily_links.view', 'daily_links.upload') AND
       (g."isSystem" OR g."name" IN ('Admin', 'Premium', 'Standard')))
   OR (p."key" = 'admin.daily_links.manage' AND (g."isSystem" OR g."name" = 'Admin'))
ON CONFLICT ("groupId", "permissionKey") DO NOTHING;
