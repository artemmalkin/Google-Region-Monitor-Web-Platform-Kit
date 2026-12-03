-- CreateEnum
CREATE TYPE "TaskType" AS ENUM ('PROFILE_REPORT', 'CUSTOM_QUERY', 'SCHEDULED_REPORT');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('QUEUED', 'WAITING', 'RUNNING', 'CANCELLING', 'COMPLETED', 'COMPLETED_WITH_WARNINGS', 'FAILED', 'CANCELLED', 'RETRY_SCHEDULED');

-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('SUCCESS', 'PARTIAL', 'FAILED');

-- CreateEnum
CREATE TYPE "SchedulePolicy" AS ENUM ('CUSTOM', 'DISABLED', 'INHERIT');

-- CreateEnum
CREATE TYPE "ScheduleKind" AS ENUM ('CRON', 'INTERVAL');

-- CreateTable
CREATE TABLE "Task" (
    "id" UUID NOT NULL,
    "type" "TaskType" NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'QUEUED',
    "priority" INTEGER NOT NULL,
    "profileId" TEXT NOT NULL,
    "profileRevision" INTEGER NOT NULL,
    "initiatedById" UUID,
    "dedupeKey" TEXT NOT NULL,
    "activeKey" TEXT,
    "requestConfig" JSONB NOT NULL,
    "attemptNo" INTEGER NOT NULL DEFAULT 0,
    "readyAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "startedAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),
    "errorCode" TEXT,

    CONSTRAINT "Task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaskSubscriber" (
    "taskId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "joinedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskSubscriber_pkey" PRIMARY KEY ("taskId","userId")
);

-- CreateTable
CREATE TABLE "TaskRequest" (
    "userId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "intent" TEXT NOT NULL,
    "taskId" UUID NOT NULL,

    CONSTRAINT "TaskRequest_pkey" PRIMARY KEY ("userId","key")
);

-- CreateTable
CREATE TABLE "TaskDispatch" (
    "taskId" UUID NOT NULL,
    "availableAt" TIMESTAMPTZ(3) NOT NULL,
    "leaseId" UUID,
    "deliveredAt" TIMESTAMPTZ(3),
    "failures" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "TaskDispatch_pkey" PRIMARY KEY ("taskId")
);

-- CreateTable
CREATE TABLE "TaskEvent" (
    "id" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "status" "TaskStatus" NOT NULL,
    "action" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaskAttempt" (
    "taskId" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "status" "TaskStatus" NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "errorCode" TEXT,

    CONSTRAINT "TaskAttempt_pkey" PRIMARY KEY ("taskId","number")
);

-- CreateTable
CREATE TABLE "ProfileSchedule" (
    "id" TEXT NOT NULL,
    "profileId" TEXT,
    "policy" "SchedulePolicy" NOT NULL,
    "kind" "ScheduleKind" NOT NULL,
    "cron" TEXT,
    "intervalMins" INTEGER,
    "timezone" TEXT NOT NULL,
    "windowStart" TEXT,
    "windowEnd" TEXT,
    "activeFrom" TIMESTAMPTZ(3),
    "activeUntil" TIMESTAMPTZ(3),
    "settings" JSONB NOT NULL,
    "nextRunAt" TIMESTAMPTZ(3),
    "lastRunAt" TIMESTAMPTZ(3),
    "lastStartedAt" TIMESTAMPTZ(3),
    "lastSuccessAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProfileSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduleRun" (
    "scheduleId" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "scheduledAt" TIMESTAMPTZ(3) NOT NULL,
    "taskId" UUID,
    "errorCode" TEXT,

    CONSTRAINT "ScheduleRun_pkey" PRIMARY KEY ("scheduleId","profileId","scheduledAt")
);

-- CreateTable
CREATE TABLE "Report" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "latestSuccessfulVersionId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Report_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReportVersion" (
    "id" UUID NOT NULL,
    "reportId" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "ReportStatus" NOT NULL,
    "generatedAt" TIMESTAMPTZ(3) NOT NULL,
    "content" JSONB,
    "summary" JSONB,

    CONSTRAINT "ReportVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Task_activeKey_key" ON "Task"("activeKey");

-- CreateIndex
CREATE INDEX "Task_status_priority_createdAt_idx" ON "Task"("status", "priority", "createdAt");

-- CreateIndex
CREATE INDEX "Task_profileId_status_idx" ON "Task"("profileId", "status");

-- CreateIndex
CREATE INDEX "TaskSubscriber_userId_idx" ON "TaskSubscriber"("userId");

-- CreateIndex
CREATE INDEX "TaskDispatch_availableAt_idx" ON "TaskDispatch"("availableAt");

-- CreateIndex
CREATE INDEX "TaskEvent_taskId_createdAt_idx" ON "TaskEvent"("taskId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProfileSchedule_profileId_key" ON "ProfileSchedule"("profileId");

-- CreateIndex
CREATE INDEX "ProfileSchedule_policy_nextRunAt_idx" ON "ProfileSchedule"("policy", "nextRunAt");

-- CreateIndex
CREATE INDEX "ScheduleRun_taskId_idx" ON "ScheduleRun"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "Report_key_key" ON "Report"("key");

-- CreateIndex
CREATE UNIQUE INDEX "Report_latestSuccessfulVersionId_key" ON "Report"("latestSuccessfulVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "ReportVersion_taskId_key" ON "ReportVersion"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "ReportVersion_reportId_version_key" ON "ReportVersion"("reportId", "version");

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_profileId_profileRevision_fkey" FOREIGN KEY ("profileId", "profileRevision") REFERENCES "ProfileRevision"("profileId", "revision") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_initiatedById_fkey" FOREIGN KEY ("initiatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskSubscriber" ADD CONSTRAINT "TaskSubscriber_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskSubscriber" ADD CONSTRAINT "TaskSubscriber_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskRequest" ADD CONSTRAINT "TaskRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskRequest" ADD CONSTRAINT "TaskRequest_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskDispatch" ADD CONSTRAINT "TaskDispatch_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskEvent" ADD CONSTRAINT "TaskEvent_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskAttempt" ADD CONSTRAINT "TaskAttempt_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfileSchedule" ADD CONSTRAINT "ProfileSchedule_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleRun" ADD CONSTRAINT "ScheduleRun_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "ProfileSchedule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleRun" ADD CONSTRAINT "ScheduleRun_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Report" ADD CONSTRAINT "Report_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Report" ADD CONSTRAINT "Report_latestSuccessfulVersionId_fkey" FOREIGN KEY ("latestSuccessfulVersionId") REFERENCES "ReportVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportVersion" ADD CONSTRAINT "ReportVersion_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "Report"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportVersion" ADD CONSTRAINT "ReportVersion_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Extend the default groups with permissions introduced in this stage.
WITH added AS (
  INSERT INTO "Permission" ("key", "description", "category") VALUES
  ('admin.schedules.manage', 'Управление расписаниями', 'admin'),
  ('collection.google_api_type.ai_mode', 'Google AI Mode как вид поиска', 'collection'),
  ('collection.google_api_type.web_news', 'Веб-поиск и новости', 'collection'),
  ('collection.google_api_type.news', 'Поиск новостей', 'collection'),
  ('collection.google_api_type.web', 'Веб-поиск', 'collection'),
  ('collection.mode.combined', 'Комбинированный режим', 'collection'),
  ('collection.mode.2captcha_scrape', 'Режим 2Captcha Scrape', 'collection'),
  ('collection.mode.google_api', 'Режим Google Search API', 'collection'),
  ('tasks.retry', 'Повтор безопасно завершившихся заданий', 'tasks'),
  ('tasks.cancel_all', 'Отмена общих заданий', 'tasks'),
  ('tasks.cancel_own', 'Отмена своих заданий', 'tasks'),
  ('tasks.view_all', 'Просмотр всех доступных заданий', 'tasks'),
  ('tasks.view_own', 'Просмотр своих заданий', 'tasks'),
  ('reports.force_refresh', 'Запрос обновления отчёта', 'reports'),
  ('reports.generate_profile', 'Постановка отчёта в очередь', 'reports'),
  ('reports.view_all', 'Просмотр личных отчётов пользователей', 'reports'),
  ('reports.view', 'Просмотр отчётов', 'reports')
  RETURNING "key"
)
INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", true
FROM "PermissionGroup" g
CROSS JOIN added p
WHERE g."isSystem"
 OR (
   g."name" = 'Admin'
   AND EXISTS (
     SELECT 1 FROM "GroupPermission" gp
     WHERE gp."groupId" = g.id AND gp."permissionKey" = 'admin.users.manage' AND gp.enabled
   )
   AND EXISTS (
     SELECT 1 FROM "GroupPermission" gp
     WHERE gp."groupId" = g.id AND gp."permissionKey" = 'admin.profiles.manage' AND gp.enabled
   )
 )
 OR (
   g."name" IN ('Standard', 'Premium') AND p."key" IN ('reports.view', 'tasks.view_own')
   AND EXISTS (
     SELECT 1 FROM "GroupPermission" gp
     WHERE gp."groupId" = g.id AND gp."permissionKey" = 'profiles.view' AND gp.enabled
   )
 );
