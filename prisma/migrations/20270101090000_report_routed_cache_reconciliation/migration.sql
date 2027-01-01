ALTER TABLE "ReportVersion" ADD COLUMN "routedCachePending" BOOLEAN NOT NULL DEFAULT false;

DROP INDEX "ReportVersion_routing_pending_idx";
CREATE INDEX "ReportVersion_routing_pending_idx" ON "ReportVersion" ("generatedAt", id)
  WHERE "routingPending" OR "routedCachePending";

UPDATE "ReportVersion" v SET "routedCachePending" = true
FROM "Report" r
JOIN "Profile" p ON p.id = r."profileId"
WHERE r.key = 'profile:' || p.id AND p."isActive" AND p."deletedAt" IS NULL
  AND v.id = (
    SELECT latest.id FROM "ReportVersion" latest
    WHERE latest."reportId" = r.id AND latest.status IN ('SUCCESS', 'PARTIAL')
    ORDER BY latest.version DESC LIMIT 1
  );
