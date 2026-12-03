# Модель данных и API — проектная схема

Документ задаёт стартовую модель для Prisma/PostgreSQL. Claude Code может нормализовать/уточнить её, но должен сохранить все сущности, ограничения и бизнес-семантику.

## 1. Сущности и связи

### Identity & permissions

**User**
- `id` UUID PK
- `email` unique, normalized
- `username` unique, normalized (если email не используется как login)
- `displayName`
- `passwordHash`
- `status`: `ACTIVE | BLOCKED | DISABLED | INVITED`
- `lastLoginAt`, `createdAt`, `updatedAt`, `blockedAt`, `blockedById`

**PermissionGroup**
- `id`, `name` unique, `description`, `isSystem`, `isArchived`, timestamps

**Permission**
- `key` PK (например `reports.generate_profile`)
- `description`, `category`

**GroupPermission**
- `groupId`, `permissionKey`, `enabled`
- дополнительные policy fields/JSON limits или нормализованная `PermissionLimit`
- unique `(groupId, permissionKey)`

**UserGroupAssignment**
- `userId`, `groupId`, `assignedById`, `assignedAt`
- на MVP один основной group на пользователя; заложить расширяемую схему, если позже понадобится несколько.

**UserPermissionOverride**
- `userId`, `permissionKey`, `effect: ALLOW | DENY`, `scopeType`, `scopeId`, `limits`, `reason`, `createdById`, timestamps
- unique для user + permission + scope.

**UserSession**
- `id`, `userId`, `refreshTokenHash`, `createdAt`, `lastSeenAt`, `expiresAt`, `revokedAt`, `ipAddress`, `userAgent`, `deviceLabel`

**Invitation**
- `id`, `userId`, `tokenHash`, `expiresAt`, `usedAt`, `createdById`

### Profiles

**Profile**
- `id` string stable (например `argentina`)
- `name`, `profileType: STANDARD | CUSTOM`
- `region`, `interfaceLang`, `resultLangs` JSON/string array
- `profileGroup`, `isActive`, `visibility`, `ownerUserId` nullable
- `currentRevision`, `createdAt`, `updatedAt`

**ProfileRevision**
- `id`, `profileId`, `revision`, `configJson`, `createdById`, `createdAt`, `changeNote`
- `configJson` содержит `queryGroups`, `queries`, `allowedDomains`, `excludedDomains`, и остальные исходные параметры
- unique `(profileId, revision)`

**ProfileSchedule**
- `id`, `profileId` nullable (null = global), `enabled`, `cronExpression` or interval, `timezone`, `mode`, `settingsJson`, `nextRunAt`, `lastRunAt`, `lastSuccessAt`, `createdById`, timestamps
- правило выбора: schedule профиля overrides global; отключённое per-profile расписание не должно автоматически означать наследование глобального без ясного UI label. Рекомендуется явное `inheritGlobal` flag.

### Tasks & reports

**Task**
- `id` UUID/string public ID
- `type: PROFILE_REPORT | CUSTOM_QUERY | SCHEDULED_REPORT`
- `status`
- `priority`
- `initiatedByUserId` nullable (null = system scheduler)
- `profileId`, `profileRevisionId` nullable
- `dedupeKey` unique while active / transactionally guarded
- `requestConfigJson` sanitized (без секретов)
- `progressJson`
- `startedAt`, `finishedAt`, `createdAt`, `updatedAt`
- `errorCode`, `safeErrorMessage`
- `providerTaskRefs` stored as related records, not secret values

**TaskSubscriber**
- `taskId`, `userId`, `joinedAt`, `notificationState`
- позволяет нескольким пользователям присоединиться к одной генерации

**TaskEvent**
- `id`, `taskId`, `eventType`, `statusFrom`, `statusTo`, `message`, `metadataJson`, `createdAt`

**TaskAttempt**
- `id`, `taskId`, `attemptNo`, `provider`, `startedAt`, `finishedAt`, `status`, `providerTaskId`, `errorCode`, `safeMetadataJson`
- provider task IDs должны иметь уникальное ограничение по provider, когда применимо.

**Report**
- `id`, `scope: PROFILE | PRIVATE_QUERY`, `profileId` nullable, `ownerUserId` nullable
- `latestSuccessfulVersionId` nullable
- `visibility`, timestamps

**ReportVersion**
- `id`, `reportId`, `taskId`, `versionNo`, `status: SUCCESS | PARTIAL | FAILED`, `generatedAt`
- `rendererVersion`, `profileRevisionId`, `parametersJson`, `summaryJson`
- `htmlStorageKey`, `jsonStorageKey`, `csvStorageKey` nullable
- unique `(reportId, versionNo)`

**ReportResult** (если result хранится реляционно, иначе JSONB/файловое хранилище с нужными индексами)
- `id`, `reportVersionId`, `queryText`, `queryGroup`, `pageNumber`, `title`, `snippet`, `displayUrl`, `siteUrlHint`, `resolvedUrl`, `normalizedUrl`, `providerSource`, `discoveredAt`, `rawMetadataJson`
- dedupe key по версии + normalizedUrl + query/page semantics, согласно требованиям отчёта.

### Provider usage / costs

**UsageEvent**
- `id`, `taskId`, `taskAttemptId` nullable, `provider`, `providerTaskId`, `operation`, `units`, `actualAmount` nullable, `estimatedAmount` nullable, `currency`, `costStatus: ACTUAL | ESTIMATED | UNKNOWN`, `occurredAt`, `metadataJson`
- unique provider + providerTaskId + operation where provider response позволяет.

**ProviderSecret**
- `id`, `provider`, `secretName`, `encryptedValue`, `keyVersion`, `isActive`, `updatedById`, timestamps
- encrypted at application layer via master encryption key from environment/secret manager; не отдавать frontend.

**ProviderConfig**
- `provider`, `configJson`, `enabled`, `updatedById`, timestamps.

### API, logs, presence, system

**ApiToken**
- `id`, `userId`, `name`, `tokenHash`, `scopes[]`, `lastUsedAt`, `expiresAt`, `revokedAt`, `createdAt`

**ApiRequestLog**
- `id`, `userId`, `apiTokenId`, `requestId`, `method`, `pathTemplate`, `statusCode`, `durationMs`, `ipAddress`, `createdAt`
- не сохранять bearer token или весь query string, содержащий потенциальные секреты.

**AuditLog**
- `id`, `actorUserId`, `targetUserId` nullable, `action`, `entityType`, `entityId`, `requestId`, `ipAddress`, `metadataJson`, `createdAt`

**PresenceSession**
- `id`, `userId`, `userSessionId`, `status`, `startedAt`, `lastHeartbeatAt`, `lastActivityAt`, `endedAt`, `lastIpAddress`, `userAgentSummary`

**PresenceTab**
- `id`, `presenceSessionId`, `tabClientId`, `currentRoute`, `routeEnteredAt`, `lastSeenAt`, `isVisible`, `isFocused`, `status`
- Только route/page внутри GRM web app, не URL чужих сайтов.

**SystemEvent / WorkerHeartbeat**
- состояние worker, queue counts, health snapshots, errors; не хранить секреты.

## 2. Индексы и ограничения

- Индекс tasks по status + priority + createdAt.
- Индекс tasks по `profileId`, `initiatedByUserId`, `dedupeKey`.
- Уникальность активного dedupe key обеспечивает транзакция/таблица reservation/partial unique index или отдельная lock table, совместимая с выбранной БД миграцией.
- Индекс reports по profileId + latest version.
- Индекс report versions по reportId + versionNo.
- Индекс audit log по actor + date/action.
- Индекс presence по userId + status + lastHeartbeatAt.
- Уникальность provider task reference для предотвращения двойного учёта.
- Все суммы — decimal, не float.
- Все даты — UTC `timestamptz`; расписания хранят IANA timezone.
- Внешние ID не использовать вместо внутренних FK.

## 3. API контракт

Base path: `/api/v1`.

### Profiles

- `GET /profiles` — доступные профили; фильтрация/пагинация.
- `GET /profiles/:profileId` — профиль + разрешённые метаданные.
- `GET /profiles/:profileId/report` можно сделать alias для latest endpoint.

### Reports

- `GET /reports/:profileId/latest` — latest successful profile report.
- `POST /reports/:profileId/generate` — создание/присоединение к заданию.
- `GET /reports/:reportId` — metadata report.
- `GET /reports/:reportId/content?format=html|json|csv` — authorisation gated content.
- `GET /reports/:reportId/versions` — история версий, если есть permission.

### Tasks

- `GET /tasks` — текущему пользователю только свои задания; администратор — все по праву.
- `GET /tasks/:taskId` — статус.
- `POST /tasks/:taskId/cancel` — отмена с проверкой права.

### Account and usage

- `GET /account/me`
- `GET /account/usage`
- `GET /account/sessions` — свои сессии, если включено.

### API token management

- `POST /account/api-tokens`
- `GET /account/api-tokens`
- `DELETE /account/api-tokens/:id`
- Токен показывать один раз при создании. В БД — только hash.

### Admin (через `/admin` namespace или versioned API)

- Users CRUD/activate/block/unblock
- Permission groups and individual overrides
- Profiles and revisions
- Schedules
- Queue and tasks
- Provider config / secrets
- Costs and logs
- Presence and system status
- Backup status/operations

## 4. Пример API сценария: взять последний отчёт

```http
GET /api/v1/reports/argentina/latest
Authorization: Bearer <TOKEN>
```

Успех — `200 OK`, JSON с profile, report id/version, generatedAt и безопасной ссылкой `contentUrl`. Если отчёта ещё нет — `404 REPORT_NOT_FOUND` либо согласованный `200` с `report: null`; выбрать один контракт и документировать его в OpenAPI. Рекомендуется `404` для отсутствующего отчёта, `403` для недостатка прав.

## 5. Пример запуска новой генерации

```http
POST /api/v1/reports/argentina/generate
Authorization: Bearer <TOKEN>
Idempotency-Key: 8f4f1b1e-...
Content-Type: application/json
```

```json
{
  "mode": "combined",
  "forceRefresh": true,
  "period": "day",
  "maxPages": 3,
  "queryGroupIds": ["news", "politics"]
}
```

Ответ `202 Accepted`:

```json
{
  "success": true,
  "taskId": "task_01...",
  "status": "queued",
  "deduplicated": false,
  "statusUrl": "/api/v1/tasks/task_01..."
}
```

Если есть эквивалентное активное задание, вернуть его ID с `deduplicated: true` и не создавать повторные provider tasks.

## 6. OpenAPI и версионирование

- Автоматически генерировать Swagger/OpenAPI.
- DTO validation с whitelist/forbid unknown properties.
- Схемы JSON и enum синхронизировать с frontend типами.
- Breaking changes — новый API version.
- Ошибки содержат `code`, `message`, `requestId` и sanitised `details`.
- Rate limit и authorization scope документировать.
