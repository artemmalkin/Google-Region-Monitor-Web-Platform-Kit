# Google Region Monitor Web Platform

Первый рабочий срез закрытой веб-платформы включает вход и выход, создание первого администратора из терминала, модель групп и персональных прав, просмотр и поиск по 19 стандартным профилям. PostgreSQL хранит исходное содержимое каждой ревизии, отдельно от пользовательских сессий. Redis и BullMQ выполняют служебную очистку истёкших сессий. Состояние сервиса доступно через health checks.

## Запуск на Windows и Linux

Нужны Docker Desktop с WSL 2 на Windows или Docker Engine с Compose на Linux. На MacBook Air 2017 проект можно редактировать в VS Code, а контейнеры и проверки запускать на Windows или удалённом Linux.

Создайте локальный .env из .env.example. Запишите в POSTGRES_PASSWORD случайное значение из 48 шестнадцатеричных символов. Формат нужен, потому что Compose подставляет значение в URL PostgreSQL.

На Windows:

```powershell
Copy-Item .env.example .env
$grmBytes = New-Object byte[] 24
$grmRng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$grmRng.GetBytes($grmBytes)
[BitConverter]::ToString($grmBytes).Replace('-', '').ToLowerInvariant()
$grmRng.Dispose()
```

На Linux:

```bash
cp .env.example .env
openssl rand -hex 24
```

После сохранения .env выполните:

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps -a
docker compose exec api npm run profiles:import
docker compose exec api npm run admin:create
```

API применяет миграции при запуске. Worker и Nginx запускаются после прохождения проверок API. Команда `docker compose exec api npm run db:migrate` позволяет явно проверить и применить миграции. CLI администратора запрашивает email, имя и пароль от 15 символов, скрывает набираемый пароль и работает только для пустой таблицы пользователей. При повторном импорте исходного каталога результат `created: 0` и `revised: 0` ожидаем.

Откройте http://localhost:8080 и войдите созданной учётной записью. После первого импорта каталог должен показать 19 профилей, 78 групп запросов и 84 поисковые строки в исходных данных. Расходов при запуске этого среза нет.

- `/health` проверяет, что API отвечает.
- `/ready` проверяет PostgreSQL и Redis. Внутренний Worker проверяется отдельно в Compose.
- `/api/docs-json` отдаёт создаваемый из NestJS контракт OpenAPI в JSON.
- `docker compose logs api worker` показывает состояние процессов. Данные PostgreSQL и Redis хранятся в именованных volumes.

Loopback по умолчанию подходит для проверки с самого хоста. При смене порта или hostname измените APP_BASE_URL так, чтобы он совпадал с адресом браузера. Для HTTPS cookie автоматически получает Secure. Для доступа с других устройств применяется отдельный HTTPS reverse proxy или защищённая сеть согласно инструкции запуска. Встроенный Nginx рассчитан на проксирование к API из того же origin. При внешнем proxy понадобится настроить передачу IP доверенным способом перед эксплуатацией.

Инструкции из пакета — [разработка на Mac](deployment/01_MAC_DEVELOPMENT_RU.md), [запуск на Windows](deployment/02_WINDOWS_RUN_SERVER_RU.md) и [доступ пользователей](deployment/03_USER_ACCESS_AND_GO_LIVE_RU.md). Команды и порты текущего среза приведены в этом README.

## Проверки

Node.js зафиксирован через .nvmrc, зависимости — через package-lock.json. На машине с Node.js 24:

```bash
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test
npm run test:extension
```

Для интеграционного сценария задайте DATABASE_URL и REDIS_URL отдельного тестового окружения, APP_BASE_URL и GRM_INTEGRATION_TESTS=1. Нужна чистая PostgreSQL. После `npm run db:migrate` выполните `npm run test:integration`. Сценарий записывает тестовые данные, запускает реальный NestJS на временном порту и проверяет BullMQ Worker. GitHub Actions поднимает тестовые PostgreSQL и Redis автоматически.

Для Vite в режиме разработки установите APP_BASE_URL в http://localhost:5173, задайте DATABASE_URL и REDIS_URL и соберите сервер через `npm run build:server`. Запустите `npm run start:api` и `npm run dev:web` в разных терминалах. По умолчанию Vite пересылает API-запросы на порт 3000, значение GRM_DEV_API_URL позволяет заменить адрес.

Подробности находятся в [аудите расширения](SOURCE_FEATURE_MATRIX.md), [архитектуре](ARCHITECTURE.md), [плане](IMPLEMENTATION_PLAN.md) и [открытых решениях](OPEN_DECISIONS.md). Следующий этап включает приглашения, смену пароля, отзыв сессий и управление группами. Коллекторы, отчёты, платные задания и расписания мониторинга запланированы в следующих срезах.
