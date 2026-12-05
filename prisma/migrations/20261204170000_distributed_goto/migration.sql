-- AlterTable
ALTER TABLE "ReportVersion" ADD COLUMN     "gotoIndexed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "gotoLastServedAt" TIMESTAMPTZ(3),
ADD COLUMN     "gotoRevision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gotoWatchedUntil" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "GotoResolution" (
    "id" CHAR(64) NOT NULL,
    "url" TEXT NOT NULL,
    "target" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "readyAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "leaseId" UUID,
    "leasedTo" UUID,
    "leaseUntil" TIMESTAMPTZ(3),
    "resolvedBy" UUID,

    CONSTRAINT "GotoResolution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReportGoto" (
    "reportId" UUID NOT NULL,
    "gotoId" CHAR(64) NOT NULL,

    CONSTRAINT "ReportGoto_pkey" PRIMARY KEY ("reportId","gotoId")
);

-- CreateIndex
CREATE UNIQUE INDEX "GotoResolution_leaseId_key" ON "GotoResolution"("leaseId");

-- CreateIndex
CREATE INDEX "GotoResolution_leasedTo_leaseUntil_idx" ON "GotoResolution"("leasedTo", "leaseUntil");

-- CreateIndex
CREATE INDEX "GotoResolution_updatedAt_idx" ON "GotoResolution"("updatedAt");

-- CreateIndex
CREATE INDEX "ReportGoto_gotoId_idx" ON "ReportGoto"("gotoId");

-- CreateIndex
CREATE INDEX "ReportVersion_gotoWatchedUntil_idx" ON "ReportVersion"("gotoWatchedUntil");

-- AddForeignKey
ALTER TABLE "ReportGoto" ADD CONSTRAINT "ReportGoto_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "ReportVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportGoto" ADD CONSTRAINT "ReportGoto_gotoId_fkey" FOREIGN KEY ("gotoId") REFERENCES "GotoResolution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
