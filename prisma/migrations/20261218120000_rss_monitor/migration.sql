CREATE TABLE "RssSettings" (
  "id" TEXT PRIMARY KEY,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "intervalMins" INTEGER NOT NULL DEFAULT 60,
  "retentionDays" INTEGER NOT NULL DEFAULT 3,
  "timezone" TEXT NOT NULL DEFAULT 'UTC'
);
CREATE TABLE "RssFeed" (
  "domain" TEXT PRIMARY KEY REFERENCES "MediaDomain"("domain") ON DELETE CASCADE ON UPDATE CASCADE,
  "url" TEXT,
  "manual" BOOLEAN NOT NULL DEFAULT false,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "nextAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "checkedAt" TIMESTAMPTZ(3),
  "successAt" TIMESTAMPTZ(3),
  "lastError" TEXT,
  "failures" INTEGER NOT NULL DEFAULT 0,
  "lease" UUID,
  "etag" TEXT,
  "lastModified" TEXT
);
CREATE INDEX "RssFeed_enabled_nextAt_idx" ON "RssFeed"("enabled", "nextAt");
CREATE TABLE "RssArticle" (
  "domain" TEXT NOT NULL REFERENCES "RssFeed"("domain") ON DELETE CASCADE ON UPDATE CASCADE,
  "key" CHAR(64) NOT NULL,
  "url" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "publishedAt" TIMESTAMPTZ(3) NOT NULL,
  PRIMARY KEY ("domain", "key")
);
CREATE INDEX "RssArticle_publishedAt_idx" ON "RssArticle"("publishedAt");
CREATE INDEX "RssArticle_domain_publishedAt_idx" ON "RssArticle"("domain", "publishedAt");
CREATE TABLE "RssCountry" (
  "country" CHAR(2) PRIMARY KEY,
  "enabled" BOOLEAN NOT NULL
);
