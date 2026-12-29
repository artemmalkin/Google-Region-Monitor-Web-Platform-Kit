ALTER TABLE "RssSettings"
  ADD COLUMN "aggregatorFallback" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "gdeltEnabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "RssFeed"
  ADD COLUMN "additionalUrls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "endpointErrors" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "usingAggregator" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "GdeltArticle" (
  "domain" TEXT NOT NULL REFERENCES "MediaDomain"("domain") ON DELETE CASCADE ON UPDATE CASCADE,
  "key" CHAR(64) NOT NULL,
  "url" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "context" TEXT NOT NULL,
  "detectedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "GdeltArticle_pkey" PRIMARY KEY ("domain", "key")
);
CREATE INDEX "GdeltArticle_detectedAt_idx" ON "GdeltArticle" ("detectedAt");
CREATE INDEX "GdeltArticle_domain_detectedAt_idx" ON "GdeltArticle" ("domain", "detectedAt");

CREATE TABLE "GdeltMonitor" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "nextMinute" TIMESTAMPTZ(3) NOT NULL,
  "nextAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease" UUID,
  "startedAt" TIMESTAMPTZ(3),
  "processedAt" TIMESTAMPTZ(3),
  "lastError" TEXT,
  "files" INTEGER NOT NULL DEFAULT 0,
  "missingFiles" INTEGER NOT NULL DEFAULT 0,
  "lastMatches" INTEGER NOT NULL DEFAULT 0,
  "lastDomains" INTEGER NOT NULL DEFAULT 0
);
