-- AlterTable
ALTER TABLE "TaskRequest" ADD COLUMN     "response" JSONB;

-- AlterTable
ALTER TABLE "CollectionOperation" ADD COLUMN     "estimatedAmount" DECIMAL(20,12);

-- CreateTable
CREATE TABLE "ApiToken" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "scopes" TEXT[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "lastUsedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ApiToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiRequestLog" (
    "requestId" UUID NOT NULL,
    "apiTokenId" UUID,
    "method" TEXT NOT NULL,
    "pathTemplate" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "ipAddress" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiRequestLog_pkey" PRIMARY KEY ("requestId")
);

-- CreateTable
CREATE TABLE "ProviderUsage" (
    "providerRef" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "actualAmount" DECIMAL(20,12) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "reconciledAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderUsage_pkey" PRIMARY KEY ("providerRef")
);

-- CreateIndex
CREATE UNIQUE INDEX "ApiToken_tokenHash_key" ON "ApiToken"("tokenHash");

-- CreateIndex
CREATE INDEX "ApiToken_userId_createdAt_idx" ON "ApiToken"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ApiRequestLog_apiTokenId_createdAt_idx" ON "ApiRequestLog"("apiTokenId", "createdAt");

-- CreateIndex
CREATE INDEX "ApiRequestLog_createdAt_idx" ON "ApiRequestLog"("createdAt");

-- AddForeignKey
ALTER TABLE "ApiToken" ADD CONSTRAINT "ApiToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApiRequestLog" ADD CONSTRAINT "ApiRequestLog_apiTokenId_fkey" FOREIGN KEY ("apiTokenId") REFERENCES "ApiToken"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderUsage" ADD CONSTRAINT "ProviderUsage_providerRef_fkey" FOREIGN KEY ("providerRef") REFERENCES "CollectionOperation"("providerRef") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "Permission" ("key", "description", "category") VALUES
('api.tokens.manage_self', 'Управление собственными токенами API', 'api'),
('api.tasks.read', 'Просмотр заданий через внешний API', 'api'),
('api.reports.read', 'Чтение отчётов через внешний API', 'api'),
('api.reports.generate', 'Генерация через внешний API', 'api'),
('admin.costs.view', 'Просмотр всех расходов', 'admin');

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", true
FROM "PermissionGroup" g
CROSS JOIN (VALUES
  ('api.reports.read', 'reports.view'),
  ('api.tokens.manage_self', 'reports.view'),
  ('api.tasks.read', 'tasks.view_own'),
  ('api.reports.generate', 'reports.generate_profile'),
  ('admin.costs.view', 'admin.users.manage')
) p("key", "existing")
WHERE g."isSystem" OR EXISTS (
  SELECT 1 FROM "GroupPermission" gp
  WHERE gp."groupId"=g."id" AND gp."permissionKey"=p."existing" AND gp."enabled"
);

ALTER TABLE "ProviderUsage" ADD CONSTRAINT "ProviderUsage_valid_amount" CHECK ("actualAmount" >= 0);
ALTER TABLE "CollectionOperation" ADD CONSTRAINT "CollectionOperation_valid_estimate" CHECK ("estimatedAmount" IS NULL OR "estimatedAmount" >= 0);
