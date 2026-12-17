ALTER TABLE "DailyUpload" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'web';

CREATE TABLE "DailyMailCursor" (
    "id" CHAR(64) NOT NULL,
    "lastUid" BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT "DailyMailCursor_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DailyMailSettings" (
    "id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "address" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "user" TEXT NOT NULL,
    "secret" BYTEA NOT NULL,
    "intervalSeconds" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "lastCheckedAt" TIMESTAMPTZ(3),
    "lastError" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "DailyMailSettings_pkey" PRIMARY KEY ("id")
);
