CREATE TABLE "CompanionBrowser" (
    "tokenId" UUID NOT NULL,
    "clientId" TEXT NOT NULL,
    "version" TEXT,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "CompanionBrowser_pkey" PRIMARY KEY ("tokenId", "clientId"),
    CONSTRAINT "CompanionBrowser_tokenId_fkey" FOREIGN KEY ("tokenId") REFERENCES "ApiToken"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "CompanionBrowser_lastSeenAt_idx" ON "CompanionBrowser"("lastSeenAt");

CREATE TABLE "RssProxySettings" (
    "id" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'direct',
    "protocol" TEXT NOT NULL DEFAULT 'http',
    "host" TEXT NOT NULL DEFAULT '',
    "username" TEXT NOT NULL DEFAULT '',
    "password" BYTEA,
    "firstPort" INTEGER NOT NULL DEFAULT 10000,
    "lastPort" INTEGER NOT NULL DEFAULT 10999,
    "attempts" INTEGER NOT NULL DEFAULT 2,
    "cooldownSeconds" INTEGER NOT NULL DEFAULT 120,
    "timeoutMs" INTEGER NOT NULL DEFAULT 6000,
    "rotation" TEXT NOT NULL DEFAULT 'domain',
    "revision" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "RssProxySettings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RssTrafficDay" (
    "day" DATE NOT NULL,
    "route" TEXT NOT NULL,
    "requests" INTEGER NOT NULL,
    "networkErrors" INTEGER NOT NULL,
    "requestBytes" BIGINT NOT NULL,
    "responseHeaders" BIGINT NOT NULL,
    "responseBody" BIGINT NOT NULL,
    CONSTRAINT "RssTrafficDay_pkey" PRIMARY KEY ("day", "route")
);
