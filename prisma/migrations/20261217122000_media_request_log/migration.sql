CREATE TABLE "MediaRequestLog" (
  "id" UUID PRIMARY KEY,
  "providerId" UUID NOT NULL,
  "providerName" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "domainCount" INTEGER NOT NULL,
  "proxyPort" INTEGER,
  "usingKey" BOOLEAN NOT NULL,
  "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMPTZ(3),
  "error" TEXT
);
CREATE INDEX "MediaRequestLog_startedAt_id_idx" ON "MediaRequestLog"("startedAt", id);
CREATE INDEX "MediaRequestLog_providerId_startedAt_id_idx" ON "MediaRequestLog"("providerId", "startedAt", id);
