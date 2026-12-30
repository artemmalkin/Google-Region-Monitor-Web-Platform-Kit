ALTER TABLE "GdeltMonitor"
  ADD COLUMN "currentMinute" TIMESTAMPTZ(3),
  ADD COLUMN "lastFileMinute" TIMESTAMPTZ(3),
  ADD COLUMN "lastFailedMinute" TIMESTAMPTZ(3);

CREATE TABLE "GdeltRetryFile" (
  minute TIMESTAMPTZ(3) PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 1,
  "nextAt" TIMESTAMPTZ(3) NOT NULL,
  error TEXT NOT NULL
);
CREATE INDEX "GdeltRetryFile_nextAt_minute_idx" ON "GdeltRetryFile" ("nextAt", minute);

-- Preserve the blocked file from the previous single-cursor worker.
INSERT INTO "GdeltRetryFile" (minute, "nextAt", error)
SELECT "nextMinute", now() + interval '5 minutes', "lastError"
FROM "GdeltMonitor" WHERE "lastError" IS NOT NULL;

UPDATE "GdeltMonitor"
SET "lastFailedMinute" = "nextMinute", "nextMinute" = "nextMinute" + interval '1 minute',
  lease = NULL, "nextAt" = now()
WHERE "lastError" IS NOT NULL;

UPDATE "GdeltMonitor" SET "currentMinute" = "nextMinute" WHERE lease IS NOT NULL;
