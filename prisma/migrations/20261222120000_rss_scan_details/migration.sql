ALTER TABLE "RssFeed"
    ADD COLUMN "phase" TEXT,
    ADD COLUMN "scanStartedAt" TIMESTAMPTZ(3),
    ADD COLUMN "lastDurationMs" INTEGER,
    ADD COLUMN "lastHttpStatus" INTEGER,
    ADD COLUMN "lastItemCount" INTEGER;
