CREATE TABLE "ReportRankingUpdate" (
  "profileId" TEXT PRIMARY KEY REFERENCES "Profile"(id) ON DELETE CASCADE,
  generation BIGINT NOT NULL DEFAULT 1,
  "beforeVersion" INTEGER,
  "queuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ReportRankingUpdate_queuedAt_profileId_idx" ON "ReportRankingUpdate" ("queuedAt", "profileId");

CREATE FUNCTION queue_global_report_ranking(profile_id TEXT) RETURNS VOID AS $$
  INSERT INTO "ReportRankingUpdate" ("profileId") VALUES (profile_id)
  ON CONFLICT ("profileId") DO UPDATE SET
    generation = "ReportRankingUpdate".generation + 1,
    "queuedAt" = CURRENT_TIMESTAMP,
    "beforeVersion" = NULL;
$$ LANGUAGE sql;

CREATE FUNCTION queue_ranking_after_profile_publish() RETURNS TRIGGER AS $$
BEGIN
  IF (
    SELECT COALESCE("configJson"->'importantKeywords', '[]'::jsonb) FROM "ProfileRevision"
    WHERE "profileId" = NEW.id AND revision = OLD."currentRevision"
  ) IS DISTINCT FROM (
    SELECT COALESCE("configJson"->'importantKeywords', '[]'::jsonb) FROM "ProfileRevision"
    WHERE "profileId" = NEW.id AND revision = NEW."currentRevision"
  ) THEN
    PERFORM queue_global_report_ranking(NEW.id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Profile_rerank_global_reports" AFTER UPDATE OF "currentRevision" ON "Profile"
  FOR EACH ROW WHEN (OLD."currentRevision" IS DISTINCT FROM NEW."currentRevision")
  EXECUTE FUNCTION queue_ranking_after_profile_publish();

CREATE FUNCTION queue_ranking_after_global_report() RETURNS TRIGGER AS $$
DECLARE
  profile_id TEXT;
  profile_revision INTEGER;
BEGIN
  SELECT p.id, p."currentRevision" INTO profile_id, profile_revision
  FROM "Report" report JOIN "Profile" p ON p.id = report."profileId"
  WHERE report.id = NEW."reportId" AND report.key = 'profile:' || p.id
  FOR SHARE OF p;
  IF profile_id IS NOT NULL AND COALESCE(NEW.content->'importantKeywords', '[]'::jsonb) IS DISTINCT FROM (
    SELECT COALESCE("configJson"->'importantKeywords', '[]'::jsonb) FROM "ProfileRevision"
    WHERE "profileId" = profile_id AND revision = profile_revision
  ) THEN
    PERFORM queue_global_report_ranking(profile_id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ReportVersion_rerank_new_global_report" AFTER INSERT ON "ReportVersion"
  FOR EACH ROW WHEN (NEW.status IN ('SUCCESS', 'PARTIAL') AND NEW.content IS NOT NULL)
  EXECUTE FUNCTION queue_ranking_after_global_report();

INSERT INTO "ReportRankingUpdate" ("profileId")
SELECT p.id FROM "Profile" p
JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
JOIN "Report" report ON report.key = 'profile:' || p.id
WHERE p."deletedAt" IS NULL AND EXISTS (
  SELECT 1 FROM "ReportVersion" v WHERE v."reportId" = report.id
    AND v.status IN ('SUCCESS', 'PARTIAL') AND v.content IS NOT NULL
    AND COALESCE(v.content->'importantKeywords', '[]'::jsonb)
      IS DISTINCT FROM COALESCE(r."configJson"->'importantKeywords', '[]'::jsonb)
);
