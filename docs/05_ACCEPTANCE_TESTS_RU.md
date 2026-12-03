# Приёмочные сценарии и тест-план

Все сценарии должны быть автоматизированы там, где это разумно. Реальные provider calls не выполнять в обычном CI: использовать mocks/contracts для тестов, а live smoke tests — только вручную с тестовым ключом и явным подтверждением платных запросов.

## 1. Импорт профилей

1. Seed импортирует все 19 ID из исходного JSON.
2. Количество профилей после импорта равно исходному.
3. Для каждого профиля совпадают region, languages, allowed/excluded domains, query groups и queries.
4. Повторный запуск seed идемпотентен и не создаёт дубликаты.
5. Повреждённый профиль не приводит к частично обновлённому каталогу без error report.

## 2. Авторизация и аккаунты

1. До bootstrap Admin закрытые страницы недоступны.
2. Super Admin создаёт пользователя.
3. Пользователь получает одноразовую ссылку и задаёт пароль.
4. Повторно использовать invitation token нельзя.
5. Заблокированный аккаунт не может войти.
6. При блокировке отзываются все active sessions и API tokens.
7. Обычный Admin не может заблокировать последнего Super Admin.
8. Password hash не хранится plaintext и не попадает в API response/log.

## 3. Permissions

1. Пользователь без `reports.view` не получает содержимое отчёта, даже если знает ID.
2. Пользователь с `reports.view`, но без `reports.generate_profile`, может открыть сохранённый отчёт, но не может запустить генерацию.
3. Individual DENY перекрывает group ALLOW.
4. Individual ALLOW может расширить group policy только после админского назначения.
5. Отсутствие permission = deny.
6. API token не может превышать права пользователя.
7. UI может скрыть кнопку, но backend отказ должен работать независимо от UI.

## 4. Профили и выдача отчёта

1. Профиль показывает latest successful report.
2. Просмотр профиля не запускает сбор автоматически.
3. Если новая генерация running, старый отчёт остаётся доступен.
4. Если новая генерация failed, latest successful report не меняется.
5. История версий показывает дату, режим и статус.
6. Пользователь не видит private custom report другого пользователя.
7. Quick query не меняет исходный профиль и его revision.

## 5. Google collection и фильтры

1. `google_api` вызывает только API provider.
2. `2captcha_scrape` вызывает Scraper API.
3. `combined` запускает оба pipeline и объединяет результаты.
4. Для Web+News расход учитывает оба provider task, если они реально созданы.
5. Дублированные normalized URLs объединяются, но сохраняют source markers.
6. `excludedDomains` перекрывает `allowedDomains`.
7. После разрешения `/goto` доменные фильтры применяются снова.
8. API параметры, которые provider не поддерживает, не отображаются как выполненные.
9. При captcha/partial provider failure сохраняется диагностический статус и уже собранные данные.

## 6. SSRF / URL resolution

Отказать в запросе к:
- `localhost`, `127.0.0.1`, `::1`;
- приватным IPv4/IPv6;
- link-local адресам;
- `169.254.169.254` и иным metadata addresses;
- hostname, который DNS-resolves к запрещённому IP;
- redirect chain, где внешний URL перенаправляет на internal IP;
- `file:`, `ftp:`, `gopher:` и любым не HTTP(S) схемам;
- URL с userinfo/credential confusion.

Проверить DNS rebinding / re-resolution, redirect loops, excessive hops, timeouts, oversized responses и нестандартные порты.

## 7. Queue и deduplication

1. Два одновременных identical request создают только одну internal task.
2. Второй пользователь становится subscriber к этой задаче.
3. Provider create call выполняется один раз.
4. Оба пользователя получают результат согласно access policy.
5. Повторная доставка BullMQ job не создаёт второй provider task.
6. Случай неопределённого результата provider POST не приводит к слепому повтору.
7. При retry применяется backoff и Retry-After.
8. Глобальный и per-provider concurrency limit соблюдается при нескольких Worker processes.
9. Задания разных приоритетов обслуживаются по правилам fairness.
10. Отмена queued job работает; running provider task отменяется, если провайдер поддерживает cancel.

## 8. Scheduling

1. Глобальное расписание создаёт задания для активных стандартных профилей.
2. Per-profile schedule overrides global.
3. Disabled schedule не запускается.
4. DST/timezone корректно обрабатываются через IANA timezone.
5. После рестарта worker не создаёт дублирующие плановые задания.
6. Сохраняются last run, last success, next run и error state.

## 9. Costs

1. Реальная provider task cost учитывается один раз.
2. Повторный import provider history не создаёт дубли.
3. `estimated` не смешивается с `actual`.
4. Неизвестная стоимость не записывается как 0.
5. Cost инициатора и system scheduled costs отображаются согласно выбранной методике.
6. Пользователь не видит чужую стоимость без права.
7. Amount хранится как decimal с валютой.

## 10. API

1. Valid token с `api.reports.read` получает latest report.
2. Токен без read scope получает 403.
3. Token с `api.reports.generate` может поставить задание.
4. Token без generate scope не может запускать сбор.
5. Idempotency-Key и dedupe предотвращают повторный оплачиваемый запуск.
6. Revoked/expired token не работает.
7. API rate limit возвращает 429.
8. Ошибки не раскрывают секреты и stack trace.
9. Swagger/OpenAPI соответствует реальным DTO.

## 11. Presence

1. После login session появляется как online.
2. Каждая вкладка сайта видна отдельной PresenceTab.
3. Переход на route обновляет current page и page duration.
4. Скрытая/неактивная вкладка учитывается в idle/active policy.
5. После heartbeat timeout статус становится offline.
6. Несколько вкладок не удваивают пользователя в общем online count.
7. Администратор без `admin.presence.view` не видит список присутствия.
8. Не отправляется информация о сторонних вкладках/сайтах.
9. При блокировке сессия закрывается/отзывается.

## 12. Logs, backup, deployment

1. Audit log фиксирует создание/блокировку пользователя, изменение permissions, schedule и secrets metadata.
2. В logs отсутствуют API keys, passwords, bearer tokens и cookies.
3. Worker health/heartbeat обновляется.
4. Backup создаётся по расписанию и вручную.
5. Restore восстанавливает users, permissions, profiles, report versions и task/cost relationships.
6. `docker compose up -d --build` поднимает dev stack.
7. `docker compose ps` показывает healthy services.
8. Windows deployment доступен по localhost и по LAN адресу в пределах firewall rule.
9. В production снаружи доступны только reverse proxy HTTPS port(s); DB/Redis не опубликованы.
10. Перенос на Linux использует backup/restore, без необходимости переписывать исходники.

## 13. Регрессионные тесты исходника

Сохранены 11 исходных тестов в `source-extension/tests/`. Запустить их отдельной командой Node.js, указанной в исходном README, если окружение поддерживает. Не заменять их фиктивными тестами новой системы. Переписать важные сценарии на новые модульные тесты, потому что Chrome APIs и серверная архитектура отличаются.


## 14. Исключённые функции региональной проверки

Это отрицательные критерии приёмки: веб-версия не должна содержать следующие возможности.

1. Нет функции проверки региональности СМИ, сайтов, страниц или публичных профилей через ChatGPT.
2. Нет функции проверки региональности через загрузку содержимого страниц посредством 2Captcha Scrape и последующий AI-анализ.
3. Нет AI-классификации/фильтрации ссылок по региональной принадлежности через Google AI Mode.
4. Нет `RegionalityAnalyzer`, отдельного AI-provider, региональных статусов результатов, `REGIONALITY_CHECK` task type, `collection.regionality_check` permission, соответствующих экранов и API endpoints.
5. Обычный режим `2captcha_scrape` продолжает собирать поисковые результаты по поисковым запросам профилей; это должно оставаться рабочим режимом независимо от исключения региональной проверки.
6. Обычный `ai_mode`/`with_ai` может использоваться только как поисковый режим, если поддерживается провайдером; он не запускает классификацию региональности.
7. Наличие файлов старой функции в `source-extension/` не должно приводить к реализации этой функции в веб-приложении.
