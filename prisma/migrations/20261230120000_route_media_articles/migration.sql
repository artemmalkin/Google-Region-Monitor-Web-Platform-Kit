ALTER TABLE "ReportVersion" ADD COLUMN "routingPending" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "CollectionOperation" ADD COLUMN "resultAt" TIMESTAMPTZ(3);
CREATE INDEX "ReportVersion_routing_pending_idx" ON "ReportVersion" ("generatedAt", id) WHERE "routingPending";

CREATE TABLE "RoutedArticle" (
  domain TEXT NOT NULL REFERENCES "MediaDomain"(domain) ON DELETE CASCADE ON UPDATE CASCADE,
  key CHAR(64) NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  snippet TEXT NOT NULL,
  "detectedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "RoutedArticle_pkey" PRIMARY KEY (domain, key)
);
CREATE INDEX "RoutedArticle_detectedAt_idx" ON "RoutedArticle" ("detectedAt");
CREATE INDEX "RoutedArticle_domain_detectedAt_idx" ON "RoutedArticle" (domain, "detectedAt");
