INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", TRUE
FROM "PermissionGroup" g
CROSS JOIN (VALUES
  ('reports.generate_custom_query'),
  ('collection.mode.google_api'),
  ('collection.google_api_type.web')
) p("key")
WHERE g."name" = 'Standard' AND EXISTS (
  SELECT 1 FROM "GroupPermission" gp
  WHERE gp."groupId" = g."id" AND gp."permissionKey" = 'reports.view' AND gp."enabled"
)
ON CONFLICT ("groupId", "permissionKey") DO NOTHING;
