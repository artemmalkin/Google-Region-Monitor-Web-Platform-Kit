# Безопасность и эксплуатация

## 1. Секреты и конфигурация

- Все секреты внешних сервисов хранятся на сервере и никогда не отправляются браузеру.
- `.env` исключён из Git; `.env.example` содержит только имена переменных и фиктивные placeholder значения.
- Не помещать ключи в Vite `VITE_*` переменные: они встраиваются в frontend bundle.
- Ключи провайдеров хранить в зашифрованном виде в БД или во внешнем secret store. Ключ шифрования хранить отдельно от базы данных.
- Не выводить секреты в error logs, task payloads, HTML отчёты, экспорт или audit metadata.
- Ротация секретов должна позволять заменить ключ без пересборки frontend.
- Доступ к управлению интеграциями — только `admin.secrets.manage`.

Пример переменных, которые проект должен иметь (названия можно согласовать с разработчиком; секретные значения не задавать в документации):

```dotenv
NODE_ENV=development
APP_BASE_URL=http://localhost:5173
API_BASE_URL=http://localhost:3000
POSTGRES_DB=grm
POSTGRES_USER=grm
POSTGRES_PASSWORD=CHANGE_ME
DATABASE_URL=postgresql://grm:CHANGE_ME@postgres:5432/grm
REDIS_URL=redis://redis:6379
AUTH_ACCESS_SECRET=CHANGE_ME
AUTH_REFRESH_SECRET=CHANGE_ME
APP_ENCRYPTION_KEY=CHANGE_ME
TWO_CAPTCHA_API_KEY=
```

В production секреты должны быть длинными случайными значениями, генерироваться локально и передаваться безопасным способом. Нельзя использовать опубликованные в интернете или закоммиченные значения.

## 2. Авторизация и сессии

- Password hash: Argon2id (актуальные рекомендуемые параметры библиотеки; benchmark на сервере).
- Защищённая cookie: `HttpOnly`, `Secure` в production, `SameSite` подходящего уровня.
- CSRF защита при cookie-based auth.
- Refresh session rotation и reuse detection.
- Отзыв всех пользовательских сессий при блокировке.
- Rate limit login и invitation endpoints.
- Не сообщать, существует ли email, при ошибке восстановления/приглашения, когда это создаёт риск enumeration.
- Не оставлять тестовую учётную запись/пароль в production seed.
- Первого Super Admin создать одноразовой CLI командой, требующей указания пароля безопасным интерактивным вводом или одноразового bootstrap token.

## 3. Защита Google `/goto` / SSRF

Server-side URL resolver принимает потенциально недоверенные URL и редиректы. Обязательные меры:

1. Разрешить только `http:` и `https:`.
2. Разбирать URL стандартным URL parser; не использовать substring checks как единственную проверку.
3. Проверять hostname и все IP адреса (A/AAAA) до соединения.
4. Запрещать loopback, private, link-local, multicast, unspecified, IPv4-mapped IPv6 и специальные metadata ranges.
5. Проверять DNS resolution повторно на каждом hop; защищаться от DNS rebinding/TOCTOU (соединяться с проверенным адресом с корректным Host/SNI или применять проверенный egress proxy).
6. Отключить автоматические redirects HTTP клиента; вручную проверять каждый `Location`.
7. Ограничить максимум redirect hops, timeout, response size, concurrency и допустимые content types.
8. Не пересылать пользовательские cookies, Authorization, клиентские IP headers или внутренние заголовки.
9. Запретить нестандартные порты при отсутствии бизнес-потребности; не обращаться к локальным admin ports.
10. Сохранять конечный URL только после безопасного прохождения redirect chain.
11. Добавить тесты для localhost, 127.0.0.1, ::1, RFC1918, 169.254.169.254, IPv6 ULA/link-local, DNS rebinding, redirect to private IP, URL userinfo, encoded IP, unusual schemes.

Если безопасное разрешение невозможно — оставить ссылку unresolved и записать безопасную диагностическую причину. Не пытаться обходить ограничения целевого сайта.

## 4. Защита API и веб-интерфейса

- HTTPS обязателен для доступа из интернета.
- Backend DTO validation и размерные лимиты request body.
- CORS — только явно разрешённые origins.
- CSP и стандартные security headers.
- Защита от CSRF/XSS/SQL injection через безопасные подходы и ORM; HTML отчёты должны экранировать пользовательские/внешние поля.
- Rate limiting на login, API generation, exports и search.
- API token — криптографически случайный, в базе только hash.
- Отдельные scopes на токен, expiry/revoke, журнал использования.
- Не публиковать PostgreSQL 5432, Redis 6379 и Docker socket.
- Не принимать URL для произвольного server-side fetch от пользователя, если это не отдельный безопасный флоу.
- Административные действия требуют права и записываются в Audit Log.

## 5. Логи и приватность

- Никогда не записывать пароли, access/refresh tokens, API keys, Authorization headers.
- Search queries и URL могут быть чувствительными данными; ограничить доступ, определить срок хранения и обеспечить sanitization.
- Уведомить пользователя, что администратор видит статус присутствия и текущую страницу внутри сайта.
- Не собирать содержимое других вкладок, сайтов, клавиатурные события/текст, скриншоты или историю браузера.
- Для online tracking собирать минимум данных: статус, heartbeat, текущий route сайта, visibility/focus, timestamps; IP — только при необходимости и с определённым сроком хранения.
- Не показывать системные stack traces пользователям.

## 6. Ограничение нагрузки

Настройки должны быть доступны в Admin Settings:

- максимальное число worker processes;
- максимальные активные jobs глобально;
- лимит на каждого provider;
- concurrency по типу задания;
- лимит на пользователя;
- лимит на профиль;
- timeout для provider create/poll/result;
- max polling time;
- retry count;
- backoff base/max + jitter;
- обработка `Retry-After`;
- максимальная длина очереди/задач ожидания;
- автоматическое disable provider при повторяющихся fatal errors (circuit breaker) с оповещением администратора.

Конфигурация должна иметь безопасные начальные значения, не слишком агрессивные для Google/2Captcha.

## 7. Запуск и мониторинг

- Container healthchecks для API, DB, Redis и worker.
- API liveness/readiness endpoints.
- Worker heartbeat и last job timestamp.
- Админ dashboard: количество queued/running/failed, возраст самой старой задачи, состояние provider, last scheduler tick, DB/Redis availability, свободное место диска, последний backup.
- Логи контейнеров должны иметь rotation/retention.
- Production containers restart policy `unless-stopped` или подходящая.
- Не считать docker `restart` эквивалентом recovery платной задачи — все provider operations сверять с PostgreSQL и provider task IDs.

## 8. Резервные копии

Базовая политика:
- ежедневный `pg_dump` или физически согласованный backup PostgreSQL;
- backup отчётных файлов/объектного storage;
- backup конфигурации и инструкций восстановления;
- секреты — отдельно, зашифрованно, не внутри обычного дампа без защиты;
- минимум одна копия вне локального Windows ноутбука;
- retention: конфигурируемо, например daily 7–14, weekly 4, monthly 3; владелец подтверждает сроки.

Проверка:
1. Создать тестовый backup.
2. Развернуть чистую тестовую БД/директорию.
3. Восстановить данные и файлы.
4. Проверить пользователей, права, профили, последнюю версию отчётов и provider task links.
5. Зафиксировать результат и длительность.

## 9. Windows ноутбук как первый хост

- Не допускать sleep/hibernate во время эксплуатации.
- Подключить постоянное питание; желательно UPS.
- Проверить стабильный интернет и доступность маршрутизатора.
- Включить автозапуск Docker Desktop после входа пользователя и restart policy контейнеров.
- Запланировать Windows Update/reboot на окно обслуживания.
- Убедиться, что backup уходит за пределы того же ноутбука.
- Не считать обычный ноутбук отказоустойчивым 24/7 сервером; для постоянной внешней доступности перейти на VPS/dedicated Linux.

## 10. Миграция на Linux

1. Поднять новый Linux host и Docker Engine + Compose plugin.
2. Настроить firewall: наружу только 80/443; SSH ограничить ключами и адресами.
3. Скопировать repository и production compose config.
4. Передать `.env`/секреты через защищённый канал.
5. Поднять PostgreSQL/Redis volumes и выполнить миграции.
6. Восстановить PostgreSQL backup и report storage.
7. Проверить provider credentials, DNS, HTTPS, health checks и scheduler lock.
8. Временно остановить расписания на старом хосте перед включением на новом, чтобы не было двойных запусков.
9. Переключить домен/трафик.
10. Проверить API, пользователей, отчёты, задания и расходы.
11. Оставить старый хост выключенным или в read-only backup mode.

## 11. Инциденты

Описать runbooks для:
- Google/2Captcha недоступен;
- provider task outcome unknown после timeout;
- Redis недоступен;
- PostgreSQL недоступен;
- очередь зависла;
- диск заполнен;
- secret expired/revoked;
- пользователь заблокирован, но сессия осталась;
- backup не прошёл;
- сайт недоступен после Windows reboot.
