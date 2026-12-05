ALTER TABLE "ApiToken" ADD COLUMN "lastCompanionSeenAt" TIMESTAMPTZ(3);

INSERT INTO "Permission" ("key", "description", "category")
VALUES ('companion.connect', 'Фоновое подключение расширения и раскрытие GOTO', 'companion')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", 'companion.connect', TRUE
FROM "PermissionGroup" g
WHERE g."isSystem" OR g."name" IN ('Admin', 'Premium', 'Standard')
ON CONFLICT ("groupId", "permissionKey") DO NOTHING;
