-- AlterTable
ALTER TABLE "CollectionRun" ADD COLUMN     "preview" JSONB;

-- CreateTable
CREATE TABLE "ProviderSettings" (
    "id" TEXT NOT NULL,
    "concurrentRequests" INTEGER NOT NULL,
    "intervalMs" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProviderSettings_pkey" PRIMARY KEY ("id")
);


INSERT INTO "Permission" ("key", "description", "category")
VALUES ('admin.settings.manage', 'Настройка нагрузки 2Captcha', 'admin');

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT "id", 'admin.settings.manage', true FROM "PermissionGroup" WHERE "isSystem" OR "name" = 'Admin';

ALTER TABLE "ProviderSettings" ADD CONSTRAINT "ProviderSettings_limit_check"
CHECK ("concurrentRequests" BETWEEN 1 AND 10 AND "intervalMs" BETWEEN 0 AND 10000);

ALTER TABLE "CollectionRun" ADD COLUMN "liveRevision" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "ProviderLoadSample" (
    "at" TIMESTAMPTZ(3) NOT NULL,
    "queued" INTEGER NOT NULL,
    "running" INTEGER NOT NULL,
    CONSTRAINT "ProviderLoadSample_pkey" PRIMARY KEY ("at")
);
