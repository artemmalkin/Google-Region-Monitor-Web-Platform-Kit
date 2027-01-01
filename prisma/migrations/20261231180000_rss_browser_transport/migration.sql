ALTER TABLE "User" ADD COLUMN "rssBrowserEnabled" BOOLEAN;
ALTER TABLE "CompanionBrowser" ADD COLUMN "lastRssSeenAt" TIMESTAMPTZ(3);
CREATE INDEX "CompanionBrowser_lastRssSeenAt_idx" ON "CompanionBrowser"("lastRssSeenAt");

CREATE TABLE "RssBrowserSettings" (
    "id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "accountsDefault" BOOLEAN NOT NULL DEFAULT false,
    "waitSeconds" INTEGER NOT NULL DEFAULT 10,
    "pollSeconds" INTEGER NOT NULL DEFAULT 4,
    "perAccount" INTEGER NOT NULL DEFAULT 2,
    "maxKiB" INTEGER NOT NULL DEFAULT 512,
    CONSTRAINT "RssBrowserSettings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RssBrowserJob" (
    "id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "etag" TEXT,
    "lastModified" TEXT,
    "maxBytes" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "userId" UUID,
    "tokenId" UUID,
    "clientId" TEXT,
    "leaseId" UUID,
    "assignedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "result" JSONB,
    CONSTRAINT "RssBrowserJob_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RssBrowserJob_expiresAt_idx" ON "RssBrowserJob"("expiresAt");
CREATE INDEX "RssBrowserJob_userId_expiresAt_idx" ON "RssBrowserJob"("userId", "expiresAt");
CREATE INDEX "RssBrowserJob_tokenId_clientId_expiresAt_idx" ON "RssBrowserJob"("tokenId", "clientId", "expiresAt");
