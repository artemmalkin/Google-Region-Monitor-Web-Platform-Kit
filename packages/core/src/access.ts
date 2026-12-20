import type { Prisma } from "@prisma/client";

export const permissionCatalog = {
  "admin.notices.send": "Отправка уведомлений пользователям",
  "companion.connect": "Фоновое подключение расширения и раскрытие GOTO",
  "daily_links.view": "Проверка ссылок из ежедневных отчётов",
  "daily_links.upload": "Загрузка ежедневных отчётов DOCX",
  "admin.daily_links.manage": "Очистка базы ссылок и настройка срока хранения",
  "api.tokens.manage_self": "Управление собственными токенами API",
  "api.tasks.read": "Просмотр заданий через внешний API",
  "api.reports.read": "Чтение отчётов через внешний API",
  "api.reports.generate": "Генерация через внешний API",
  "admin.presence.view": "Просмотр присутствия на сайте",
  "admin.system_monitor.view": "Просмотр состояния сервисов",
  "admin.report_retention.manage": "Настройка сроков хранения отчётов",
  "admin.settings.manage": "Настройка нагрузки 2Captcha",
  "admin.costs.view": "Просмотр всех расходов",
  "profiles.view": "Просмотр профилей",
  "profiles.create_custom": "Создание личных профилей",
  "profiles.edit_custom": "Изменение личных профилей",
  "profiles.manage_standard": "Управление стандартными профилями",
  "admin.profiles.manage": "Управление профилями и их видимостью",
  "admin.users.manage": "Управление учётными записями",
  "admin.groups.manage": "Управление группами",
  "admin.permissions.manage": "Управление персональными правами",
  "admin.logs.view": "Просмотр журнала действий",
  "admin.schedules.manage": "Управление расписаниями",
  "collection.google_api_type.ai_mode": "Google AI Mode как вид поиска",
  "collection.google_api_type.web_news": "Веб-поиск и новости",
  "collection.google_api_type.news": "Поиск новостей",
  "collection.google_api_type.web": "Веб-поиск",
  "collection.mode.combined": "Комбинированный режим",
  "collection.mode.2captcha_scrape": "Режим 2Captcha Scrape",
  "collection.mode.google_api": "Режим Google Search API",
  "tasks.retry": "Повтор безопасно завершившихся заданий",
  "tasks.cancel_all": "Отмена общих заданий",
  "tasks.cancel_own": "Отмена своих заданий",
  "tasks.view_all": "Просмотр всех доступных заданий",
  "tasks.view_own": "Просмотр своих заданий",
  "reports.force_refresh": "Запрос обновления отчёта",
  "reports.media_regionality": "Определять региональность СМИ",
  "reports.generate_profile": "Постановка отчёта в очередь",
  "reports.view_all": "Просмотр личных отчётов пользователей",
  "reports.generate_custom_query": "Запуск одноразового поиска",
  "reports.delete": "Удаление версий отчётов",
  "reports.export": "Скачивание отчётов",
  "reports.view": "Просмотр отчётов",
} as const;

export type PermissionKey = keyof typeof permissionCatalog;
export const permissionKeys = Object.keys(permissionCatalog) as PermissionKey[];
export const viewProfiles: PermissionKey = "profiles.view";

export function isPrivileged(permission: string) {
  return (
    permission.startsWith("admin.") ||
    [
      "profiles.manage_standard",
      "tasks.view_all",
      "tasks.cancel_all",
      "tasks.retry",
      "reports.view_all",
      "reports.delete",
      "reports.force_refresh",
    ].includes(permission)
  );
}

export const personalProfileKeys: PermissionKey[] = [
  viewProfiles,
  "profiles.create_custom",
  "profiles.edit_custom",
  "reports.view",
  "api.reports.read",
  "api.tokens.manage_self",
  "api.tasks.read",
  "daily_links.view",
  "daily_links.upload",
  "companion.connect",
  "reports.export",
  "tasks.view_own",
];

const premiumKeys = permissionKeys.filter(
  (key) =>
    key.startsWith("collection.") ||
    key === "tasks.cancel_own" ||
    key === "reports.generate_profile" ||
    key === "api.reports.generate" ||
    key === "reports.generate_custom_query",
);

export const defaultGroupKeys: Record<string, PermissionKey[]> = {
  "Super Admin": permissionKeys,
  Admin: permissionKeys.filter(
    (key) =>
      key !== "admin.groups.manage" && key !== "admin.permissions.manage",
  ),
  Premium: [...personalProfileKeys, ...premiumKeys],
  Standard: [
    ...personalProfileKeys,
    "reports.generate_custom_query",
    "collection.mode.google_api",
    "collection.google_api_type.web",
  ],
};

export async function identityLock(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(190482, 2)`;
}

export async function profileLock(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(190482, 1)`;
}

export function recordAudit(
  tx: Prisma.TransactionClient,
  actorUserId: string | null,
  action: string,
  targetId: string,
  details?: Prisma.InputJsonObject,
) {
  return tx.auditEvent.create({
    data: { actorUserId, action, targetId, details },
  });
}
