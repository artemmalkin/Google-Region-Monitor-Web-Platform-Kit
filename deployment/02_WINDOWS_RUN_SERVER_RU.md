# Инструкция: запуск Google Region Monitor на рабочем Windows-ноутбуке

Эта инструкция рассчитана на Windows 11 Desktop (желательно актуальная поддерживаемая редакция) и Docker Desktop с backend WSL 2. Docker Desktop — инструмент для Windows Desktop, а не для Windows Server. Если ноутбук работает на Windows 10, сначала проверьте, поддерживается ли конкретная версия ОС текущим Docker Desktop; для нового проекта лучше обновить рабочую Windows до поддерживаемой Windows 11.

Официальная документация:
- Docker Desktop for Windows: https://docs.docker.com/desktop/setup/install/windows-install/
- WSL installation: https://learn.microsoft.com/windows/wsl/install
- Docker Compose: https://docs.docker.com/compose/

## 1. Проверить Windows и аппаратную виртуализацию

1. Нажмите `Win + R`, введите `winver`, запишите версию Windows и build.
2. Откройте Task Manager → Performance → CPU и проверьте, что **Virtualization: Enabled**.
3. Для WSL 2/Docker Desktop требуется 64-bit процессор, SLAT, включённая виртуализация BIOS/UEFI и достаточная RAM. В текущей документации Docker указывает 8 GB RAM как аппаратный минимум для WSL 2; для комфортной разработки/работы желательно больше.
4. Убедитесь, что на SSD достаточно свободного места для образов, базы и отчётов.

## 2. Установить WSL 2

Откройте **PowerShell от имени администратора** и выполните:

```powershell
wsl --install
```

Перезагрузите компьютер, если установщик попросит. Затем откройте PowerShell:

```powershell
wsl --update
wsl --set-default-version 2
wsl --status
```

Убедитесь, что WSL установлен и работает. При необходимости установите Ubuntu из Microsoft Store или через `wsl --install -d Ubuntu`.

## 3. Установить Docker Desktop

1. Скачайте актуальный Docker Desktop с https://www.docker.com/products/docker-desktop/.
2. Запустите установщик.
3. Выберите backend на базе WSL 2.
4. После установки запустите Docker Desktop и дождитесь состояния Engine running.
5. В Settings убедитесь, что включён WSL 2 based engine.
6. Если используете Ubuntu/WSL для Git и командной строки, включите WSL Integration для нужного дистрибутива.

Docker Desktop может иметь лицензионные условия для организаций определённого размера/дохода. Перед корпоративным использованием проверьте актуальные условия на сайте Docker.

## 4. Проверить Docker и Git

В PowerShell:

```powershell
docker --version
docker compose version
git --version
```

Если Git отсутствует, установите Git for Windows: https://git-scm.com/download/win

## 5. Получить код

### Вариант A — через GitHub

```powershell
mkdir C:\Projects
cd C:\Projects
git clone <YOUR_GITHUB_REPOSITORY_URL>
cd <REPOSITORY_FOLDER>
```

### Вариант B — тестовый пакет от разработчика

Распакуйте готовый **сгенерированный Claude Code веб-проект** в папку, например `C:\Projects\GoogleRegionMonitorWeb`. Исходный пакет ТЗ сам по себе ещё не содержит готового сайта и не запускается как веб-система.

## 6. Настроить переменные окружения

В корне созданного веб-проекта должен быть `.env.example`, подготовленный Claude Code. Скопируйте его:

```powershell
Copy-Item .env.example .env
```

Откройте `.env` локальным редактором. Задайте уникальные значения для БД, auth secrets, encryption key и базового URL. Не отправляйте `.env` в GitHub.

Сгенерировать случайные значения можно PowerShell:

```powershell
[Convert]::ToBase64String((1..48 | ForEach-Object { Get-Random -Maximum 256 }))
```

Выполните генерацию отдельно для каждого секрета. Не используйте одно значение для нескольких назначений. Проверьте, что `.env` присутствует в `.gitignore`.

Ключ 2Captcha добавлять только в серверную конфигурацию/админ-панель предусмотренным проектом способом. Никогда не вводить его в поле frontend-настроек, если frontend может получить это значение обратно.

## 7. Проверить конфигурацию Compose и поднять систему

```powershell
docker compose config
docker compose up -d --build
docker compose ps
```

Посмотреть журналы:

```powershell
docker compose logs -f api worker
```

Если сервисы называются иначе, используй фактические имена из `docker-compose.yml`.

При обновлении кода:

```powershell
git pull
docker compose up -d --build
```

Не удаляйте volumes при обычном обновлении. Команда `docker compose down -v` удаляет volumes и может уничтожить БД/отчёты — использовать только для явного тестового сброса после backup.

## 8. Применить миграции, импортировать профили и создать первого администратора

Claude Code должен реализовать и описать в README три административные CLI-команды. Рекомендуемые алиасы:

```powershell
docker compose exec api npm run db:migrate
docker compose exec api npm run profiles:import
docker compose exec api npm run admin:create
```

Последняя команда должна запросить email/имя/пароль интерактивно или использовать одноразовый bootstrap flow. Не передавайте production пароль как аргумент командной строки и не оставляйте тестовый пароль в репозитории.

Если в готовом приложении команды названы иначе, используйте актуальные команды его README. После создания администратора проверьте вход и смену начального пароля.

## 9. Проверить доступность на самом Windows-ноутбуке

В dev-конфигурации ожидаемые адреса могут быть:
- Frontend: `http://localhost:5173`
- API: `http://localhost:3000`
- Swagger/OpenAPI: `http://localhost:3000/api/docs`

В production compose через reverse proxy предполагаемый адрес: `http://localhost` или `https://localhost` с настроенным сертификатом. **Точные порты и адреса должны соответствовать реальному README созданного приложения.** Не публикуйте dev API напрямую для внешних пользователей.

Проверьте:
- Health/Ready;
- вход администратором;
- импорт 19 профилей;
- просмотр профиля;
- генерацию тестового отчёта только после проверки тестового API ключа и предполагаемой стоимости;
- статус worker/queue;
- просмотр logs.

## 10. Разрешить доступ из локальной сети

1. Узнайте IPv4 ноутбука в PowerShell:

```powershell
ipconfig
```

Найдите IPv4 Address активного Ethernet/Wi-Fi адаптера, например `192.168.1.50`.

2. Убедитесь, что ноутбук и пользовательские устройства находятся в одной локальной сети.
3. В Windows Defender Firewall разрешите inbound соединения только на порт reverse proxy (обычно TCP 80/443) и только для профиля **Private network**. Не открывайте наружу 3000, 5173, 5432, 6379.
4. С другого устройства в этой же сети откройте:

```text
http://192.168.1.50
```

Замените IP на фактический адрес ноутбука. Для полноценной эксплуатации используйте HTTPS даже внутри локальной сети, если сайт передаёт учётные данные.

## 11. Настройки Windows для работы в качестве сервера

На рабочем ноутбуке:
- Подключите блок питания.
- Windows Settings → System → Power: установите режим, при котором компьютер не уходит в sleep во время работы сервера.
- Настройте действие при закрытии крышки так, чтобы сервер не выключался (если это безопасно для охлаждения и эксплуатации устройства).
- Не закрывайте Docker Desktop, пока система должна работать.
- Настройте автоматический запуск Docker Desktop после входа администратора Windows.
- Настройте Docker restart policies и healthchecks.
- Обеспечьте стабильное интернет-соединение; желательно UPS.
- Делайте backups за пределы того же ноутбука.
- Обновления Windows и перезагрузки проводите в запланированное окно.

## 12. Остановка и обслуживание

Остановить контейнеры, сохранив данные:

```powershell
docker compose stop
```

Запустить обратно:

```powershell
docker compose start
```

Остановить и удалить контейнеры/сети, сохранив volumes:

```powershell
docker compose down
```

Проверить место:

```powershell
docker system df
```

Не используйте `docker system prune --volumes` без проверенного backup и понимания, какие volumes будут удалены.

## 13. Ограничения Windows-ноутбука

- Закрытая крышка/sleep, обновления, перезагрузки, перегрев или потеря Wi-Fi остановят доступность сайта.
- Ноутбук может быть недоступен из интернета из-за CGNAT или правил роутера/провайдера.
- Не рекомендуется открывать ноутбук напрямую в интернет без HTTPS reverse proxy, firewall, обновлений и backup.
- Для постоянной работы 24/7 и стабильного публичного доступа рекомендуется перенести production на выделенный Linux VPS/dedicated server.
