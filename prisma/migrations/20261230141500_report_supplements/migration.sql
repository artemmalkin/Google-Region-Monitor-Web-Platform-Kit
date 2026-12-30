ALTER TYPE "TaskType" ADD VALUE 'SUPPLEMENTAL_REPORT';
ALTER TABLE "ProfileSchedule" ADD COLUMN supplemental BOOLEAN NOT NULL DEFAULT false;
DROP INDEX "ProfileSchedule_profileId_key";
CREATE UNIQUE INDEX "ProfileSchedule_primary_profile_key" ON "ProfileSchedule" ("profileId") WHERE NOT supplemental;
CREATE INDEX "ProfileSchedule_profileId_idx" ON "ProfileSchedule" ("profileId");
ALTER TABLE "ProfileSchedule" ADD CONSTRAINT "ProfileSchedule_supplemental_profile"
  CHECK (NOT supplemental OR ("profileId" IS NOT NULL AND policy <> 'INHERIT'));

CREATE TABLE "ReportCacheUpdate" (
  domain TEXT PRIMARY KEY,
  revision BIGINT NOT NULL DEFAULT 1,
  "queuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ReportCacheUpdate_queuedAt_domain_idx" ON "ReportCacheUpdate" ("queuedAt", domain);

CREATE FUNCTION queue_report_cache_update() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  INSERT INTO "ReportCacheUpdate" (domain) VALUES (NEW.domain)
  ON CONFLICT (domain) DO UPDATE SET revision = "ReportCacheUpdate".revision + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "RssArticle_report_update" AFTER INSERT OR UPDATE ON "RssArticle"
  FOR EACH ROW EXECUTE FUNCTION queue_report_cache_update();
CREATE TRIGGER "GdeltArticle_report_update" AFTER INSERT OR UPDATE ON "GdeltArticle"
  FOR EACH ROW EXECUTE FUNCTION queue_report_cache_update();
CREATE TRIGGER "RoutedArticle_report_update" AFTER INSERT OR UPDATE ON "RoutedArticle"
  FOR EACH ROW EXECUTE FUNCTION queue_report_cache_update();

INSERT INTO "ReportCacheUpdate" (domain)
SELECT domain FROM "RssArticle"
UNION SELECT domain FROM "GdeltArticle"
UNION SELECT domain FROM "RoutedArticle";
