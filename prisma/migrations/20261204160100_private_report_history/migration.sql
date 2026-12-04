-- Old manual jobs had no persisted publication flag. Treat them as personal.
UPDATE "Task"
SET type = 'USER_REPORT', "activeKey" = CASE WHEN "activeKey" IS NULL THEN NULL ELSE 'legacy-personal:' || id::text END
WHERE type = 'PROFILE_REPORT' AND "initiatedById" IS NOT NULL;

INSERT INTO "Report" (id, key, "profileId", "nextVersion")
SELECT gen_random_uuid(), 'query:' || t.id, t."profileId", v.version + 1
FROM "Task" t JOIN "ReportVersion" v ON v."taskId" = t.id
WHERE t.type = 'USER_REPORT';

UPDATE "ReportVersion" v SET "reportId" = p.id
FROM "Task" t JOIN "Report" p ON p.key = 'query:' || t.id
WHERE t.id = v."taskId" AND t.type = 'USER_REPORT';

UPDATE "Report" r SET "latestSuccessfulVersionId" = NULL
WHERE r."latestSuccessfulVersionId" IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM "ReportVersion" v WHERE v.id = r."latestSuccessfulVersionId" AND v."reportId" = r.id);

UPDATE "Report" r SET "latestSuccessfulVersionId" = (
  SELECT v.id FROM "ReportVersion" v WHERE v."reportId" = r.id AND v.status = 'SUCCESS'
  ORDER BY v.version DESC LIMIT 1
);
