CREATE TYPE "GotoMode" AS ENUM ('WATCHED', 'CONTINUOUS', 'PAUSED');

CREATE TABLE "GotoPolicy" (
    "id" TEXT NOT NULL,
    "mode" "GotoMode" NOT NULL DEFAULT 'WATCHED',
    "watchSeconds" INTEGER NOT NULL DEFAULT 120,
    "preferWatched" BOOLEAN NOT NULL DEFAULT true,
    "backgroundDays" INTEGER,
    CONSTRAINT "GotoPolicy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GotoPolicy_watchSeconds_check" CHECK ("watchSeconds" BETWEEN 15 AND 3600),
    CONSTRAINT "GotoPolicy_backgroundDays_check" CHECK ("backgroundDays" BETWEEN 1 AND 3650)
);

CREATE INDEX "ReportVersion_gotoIndexed_generatedAt_id_idx"
    ON "ReportVersion"("gotoIndexed", "generatedAt", "id");
