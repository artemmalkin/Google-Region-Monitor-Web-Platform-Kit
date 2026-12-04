-- AlterTable
ALTER TABLE "Report" ADD COLUMN     "nextVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "ReportPolicy" (
    "id" TEXT NOT NULL,
    "reportDays" INTEGER,
    "visitDays" INTEGER NOT NULL DEFAULT 30,

    CONSTRAINT "ReportPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReportVersion_generatedAt_id_idx" ON "ReportVersion"("generatedAt", "id");


UPDATE "Report" r SET "nextVersion" = v.max_version + 1
FROM (SELECT "reportId", MAX(version) AS max_version FROM "ReportVersion" GROUP BY "reportId") v
WHERE r.id = v."reportId";

INSERT INTO "Permission" ("key", "description", "category")
VALUES ('reports.delete', 'Удаление версий отчётов', 'reports'),
       ('admin.report_retention.manage', 'Настройка сроков хранения отчётов', 'admin');

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g.id, p.key, true FROM "PermissionGroup" g
CROSS JOIN (VALUES ('reports.delete'), ('admin.report_retention.manage')) p(key)
WHERE g."isSystem" OR g.name = 'Admin';

ALTER TABLE "ReportPolicy" ADD CONSTRAINT "ReportPolicy_days_check"
CHECK (("reportDays" IS NULL OR "reportDays" BETWEEN 1 AND 3650) AND "visitDays" BETWEEN 1 AND 3650);
