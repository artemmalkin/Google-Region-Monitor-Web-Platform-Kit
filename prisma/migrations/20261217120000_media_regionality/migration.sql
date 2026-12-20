ALTER TABLE "ReportVersion"
  ADD COLUMN "mediaEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "mediaDueAt" TIMESTAMPTZ(3),
  ADD COLUMN "mediaLease" UUID,
  ADD COLUMN "mediaRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "mediaResults" JSONB,
  ADD COLUMN "mediaError" TEXT;
CREATE INDEX "ReportVersion_mediaEnabled_mediaDueAt_idx" ON "ReportVersion"("mediaEnabled", "mediaDueAt");

CREATE TABLE "MediaSettings" (
  "id" TEXT PRIMARY KEY,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "automatic" BOOLEAN NOT NULL DEFAULT false,
  "batchSize" INTEGER NOT NULL DEFAULT 20,
  "strategy" TEXT NOT NULL DEFAULT 'available',
  "proxyHost" TEXT NOT NULL DEFAULT '',
  "proxyUser" TEXT NOT NULL DEFAULT '',
  "proxyFirst" INTEGER NOT NULL DEFAULT 10000,
  "proxyLast" INTEGER NOT NULL DEFAULT 10999,
  "proxySecret" BYTEA,
  "proxyRevision" INTEGER NOT NULL DEFAULT 0,
  "cacheRevision" BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE "MediaProvider" (
  "id" UUID PRIMARY KEY,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "viaProxy" BOOLEAN NOT NULL DEFAULT false,
  "priority" INTEGER NOT NULL DEFAULT 10,
  "secret" BYTEA NOT NULL,
  "nextAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease" UUID,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "session" TEXT NOT NULL DEFAULT '',
  "proxyPort" INTEGER,
  "proxyRevision" INTEGER NOT NULL DEFAULT 0,
  "advancePort" BOOLEAN NOT NULL DEFAULT false,
  "lastError" TEXT
);
CREATE UNIQUE INDEX "MediaProvider_single_infinity" ON "MediaProvider"("kind") WHERE "kind" = 'chatinfinity';
CREATE INDEX "MediaProvider_enabled_priority_idx" ON "MediaProvider"("enabled", "priority");
CREATE TABLE "MediaDomain" (
  "domain" TEXT PRIMARY KEY,
  "country" CHAR(2),
  "kind" TEXT NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  "dueAt" TIMESTAMPTZ(3),
  "lease" UUID,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT
);
CREATE INDEX "MediaDomain_dueAt_idx" ON "MediaDomain"("dueAt");
CREATE TABLE "MediaDomainClaim" (
  "domain" TEXT PRIMARY KEY,
  "lease" UUID NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "MediaDomainClaim_lease_idx" ON "MediaDomainClaim"("lease");
CREATE INDEX "MediaDomainClaim_expiresAt_idx" ON "MediaDomainClaim"("expiresAt");

INSERT INTO "Permission" ("key","description","category")
VALUES ('reports.media_regionality','Определять региональность СМИ','reports')
ON CONFLICT DO NOTHING;
INSERT INTO "GroupPermission" ("groupId","permissionKey","enabled")
SELECT id, 'reports.media_regionality', true FROM "PermissionGroup" WHERE "isSystem" OR name = 'Admin'
ON CONFLICT DO NOTHING;
