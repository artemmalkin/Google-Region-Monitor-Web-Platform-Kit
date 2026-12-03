INSERT INTO "Permission" ("key", "description", "category") VALUES
('reports.generate_custom_query', 'Запуск одноразового поиска', 'reports'),
('reports.export', 'Скачивание отчётов', 'reports');

INSERT INTO "GroupPermission" ("groupId", "permissionKey", "enabled")
SELECT g."id", p."key", true
FROM "PermissionGroup" g
CROSS JOIN (VALUES
  ('reports.generate_custom_query', 'reports.generate_profile'),
  ('reports.export', 'reports.view')
) p("key", "existing")
WHERE g."isSystem" OR EXISTS (
  SELECT 1 FROM "GroupPermission" gp
  WHERE gp."groupId"=g."id" AND gp."permissionKey"=p."existing" AND gp."enabled"
);
