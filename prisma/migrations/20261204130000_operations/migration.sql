-- AlterTable
ALTER TABLE "User" ADD COLUMN     "lastSeenAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "PresenceTab" (
    "sessionId" UUID NOT NULL,
    "tabId" UUID NOT NULL,
    "page" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "focused" BOOLEAN NOT NULL,
    "pageSince" TIMESTAMPTZ(3) NOT NULL,
    "lastActiveAt" TIMESTAMPTZ(3) NOT NULL,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PresenceTab_pkey" PRIMARY KEY ("sessionId","tabId")
);

-- CreateIndex
CREATE INDEX "PresenceTab_lastSeenAt_idx" ON "PresenceTab"("lastSeenAt");

-- AddForeignKey
ALTER TABLE "PresenceTab" ADD CONSTRAINT "PresenceTab_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "UserSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;


INSERT INTO "Permission" ("key", "description", "category") VALUES
('admin.presence.view', 'Просмотр присутствия на сайте', 'admin'),
('admin.system_monitor.view', 'Просмотр состояния сервисов', 'admin');

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", true
FROM "PermissionGroup" g
CROSS JOIN (VALUES ('admin.presence.view'), ('admin.system_monitor.view')) p("key")
WHERE g."isSystem" OR g."name" = 'Admin';
