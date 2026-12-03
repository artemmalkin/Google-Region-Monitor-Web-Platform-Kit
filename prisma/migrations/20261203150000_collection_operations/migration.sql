-- CreateEnum
CREATE TYPE "CollectionOperationStatus" AS ENUM ('READY', 'SENDING', 'PENDING', 'DONE', 'FAILED', 'UNKNOWN', 'SKIPPED');

-- AlterTable
ALTER TABLE "ReportVersion" ADD COLUMN     "html" TEXT,
ADD COLUMN     "rendererVersion" TEXT;

-- CreateTable
CREATE TABLE "CollectionRun" (
    "taskId" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "lease" UUID NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CollectionRun_pkey" PRIMARY KEY ("taskId")
);

-- CreateTable
CREATE TABLE "CollectionOperation" (
    "taskId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "spec" JSONB NOT NULL,
    "status" "CollectionOperationStatus" NOT NULL DEFAULT 'READY',
    "submissions" INTEGER NOT NULL DEFAULT 0,
    "nextActionAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "providerRef" TEXT,
    "errorCode" TEXT,
    "result" JSONB,

    CONSTRAINT "CollectionOperation_pkey" PRIMARY KEY ("taskId","position")
);

-- CreateIndex
CREATE INDEX "CollectionRun_leaseUntil_idx" ON "CollectionRun"("leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "CollectionOperation_providerRef_key" ON "CollectionOperation"("providerRef");

-- CreateIndex
CREATE INDEX "CollectionOperation_status_nextActionAt_idx" ON "CollectionOperation"("status", "nextActionAt");

-- AddForeignKey
ALTER TABLE "CollectionRun" ADD CONSTRAINT "CollectionRun_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionOperation" ADD CONSTRAINT "CollectionOperation_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
