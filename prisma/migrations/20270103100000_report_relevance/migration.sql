ALTER TABLE "ReportPolicy" ADD COLUMN "relevanceEnabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ReportVersion"
  ADD COLUMN "relevanceOrder" INTEGER[] NOT NULL DEFAULT '{}',
  ADD COLUMN "relevanceRevision" INTEGER,
  ADD COLUMN "relevanceRankedAt" TIMESTAMPTZ(3);

-- Dirty versions and versions scored against an older model use separate queues.
CREATE INDEX "ReportVersion_pending_relevance_idx"
  ON "ReportVersion" ("generatedAt" DESC, id DESC)
  WHERE "relevanceRevision" IS DISTINCT FROM "gotoRevision"
    AND status IN ('SUCCESS', 'PARTIAL') AND content IS NOT NULL;
CREATE INDEX "ReportVersion_relevanceRankedAt_idx" ON "ReportVersion" ("relevanceRankedAt");

CREATE TABLE "ReportRelevanceExample" (
  "key" CHAR(64) PRIMARY KEY REFERENCES "DailyLink" ("key") ON DELETE CASCADE ON UPDATE CASCADE,
  "url" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "snippet" TEXT NOT NULL,
  "priority" INTEGER NOT NULL,
  "addedAt" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "ReportRelevanceExample_addedAt_key_idx" ON "ReportRelevanceExample" ("addedAt", "key");

CREATE TABLE "ReportRelevanceScan" (
  "id" TEXT PRIMARY KEY,
  "cursor" JSONB,
  "nextAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
