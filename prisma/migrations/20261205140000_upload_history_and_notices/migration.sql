ALTER TABLE "DailyLink" ADD COLUMN "preserveWithoutSources" BOOLEAN NOT NULL DEFAULT false;

UPDATE "DailyLink" l SET "preserveWithoutSources" = true
WHERE NOT EXISTS (SELECT 1 FROM "DailyLinkSource" s WHERE s."linkKey" = l."key");

CREATE TABLE "DailyUpload" (
  "id" UUID PRIMARY KEY,
  "fileName" TEXT NOT NULL,
  "ownerId" UUID REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "DailyUpload_ownerId_createdAt_id_idx" ON "DailyUpload" ("ownerId", "createdAt", "id");
CREATE INDEX "DailyUpload_createdAt_id_idx" ON "DailyUpload" ("createdAt", "id");

INSERT INTO "DailyUpload" ("id", "fileName", "createdAt")
SELECT gen_random_uuid(), s."fileName", min(l."addedAt")
FROM "DailyLinkSource" s JOIN "DailyLink" l ON l."key" = s."linkKey"
GROUP BY s."fileName";

ALTER TABLE "DailyLinkSource" ADD COLUMN "uploadId" UUID;
UPDATE "DailyLinkSource" s SET "uploadId" = u."id"
FROM "DailyUpload" u WHERE u."fileName" = s."fileName";
ALTER TABLE "DailyLinkSource" DROP CONSTRAINT "DailyLinkSource_pkey";
ALTER TABLE "DailyLinkSource" DROP COLUMN "fileName";
ALTER TABLE "DailyLinkSource" ALTER COLUMN "uploadId" SET NOT NULL;
ALTER TABLE "DailyLinkSource" ADD PRIMARY KEY ("linkKey", "uploadId");
ALTER TABLE "DailyLinkSource" ADD CONSTRAINT "DailyLinkSource_uploadId_fkey"
FOREIGN KEY ("uploadId") REFERENCES "DailyUpload"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "DailyLinkSource_uploadId_idx" ON "DailyLinkSource" ("uploadId");

CREATE TABLE "SiteNotice" (
  "id" UUID PRIMARY KEY,
  "authorId" UUID REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SiteNotice_createdAt_id_idx" ON "SiteNotice" ("createdAt", "id");
CREATE TABLE "NoticeRecipient" (
  "noticeId" UUID REFERENCES "SiteNotice"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" UUID REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "readAt" TIMESTAMPTZ(3),
  PRIMARY KEY ("noticeId", "userId")
);
CREATE INDEX "NoticeRecipient_userId_readAt_idx" ON "NoticeRecipient" ("userId", "readAt");

INSERT INTO "Permission" ("key", "description", "category")
VALUES ('admin.notices.send', 'Отправка уведомлений пользователям', 'admin')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", 'admin.notices.send', TRUE FROM "PermissionGroup" g WHERE g."isSystem" OR g."name" = 'Admin'
ON CONFLICT ("groupId", "permissionKey") DO NOTHING;
