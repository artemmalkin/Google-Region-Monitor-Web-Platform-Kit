ALTER TABLE "User" ADD COLUMN "companionLogsEnabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "CompanionLog" (
  "id" SERIAL NOT NULL,
  "userId" UUID NOT NULL,
  "action" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "error" BOOLEAN NOT NULL,
  "reason" TEXT,
  "statusCode" INTEGER,
  "durationMs" INTEGER,
  "count" INTEGER,
  "matched" INTEGER,
  "version" TEXT,
  "clientEventId" UUID,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CompanionLog_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CompanionLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "CompanionLog_userId_id_idx" ON "CompanionLog"("userId", "id");
CREATE INDEX "CompanionLog_createdAt_idx" ON "CompanionLog"("createdAt");
CREATE UNIQUE INDEX "CompanionLog_clientEventId_key" ON "CompanionLog"("clientEventId");
