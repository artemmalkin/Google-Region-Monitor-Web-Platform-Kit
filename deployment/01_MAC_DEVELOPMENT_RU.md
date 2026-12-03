# Запуск на MacBook Air 13″ 2017 с Visual Studio Code

Apple указывает macOS Monterey как последнюю официально совместимую систему для MacBook Air 13″ 2017. Для локального запуска используйте виртуальную машину Debian x86-64. VS Code, Docker Engine, Node.js и сервисы будут работать в Linux на вашем Mac. Редактор открывает файлы внутри виртуальной машины. [Модели MacBook Air и совместимость macOS](https://support.apple.com/en-us/102869)

## 1. Создать виртуальную машину

1. В терминале macOS выполните `sw_vers` и `uname -m`. Для этого ноутбука ожидается `x86_64`.
2. Установите UTM для macOS с официального сайта. В UTM выберите **Create a New Virtual Machine → Virtualize → Linux** и подключите установочный ISO Debian **amd64**. Для начала выделите 2 процессора, 4 ГБ памяти и 35–40 ГБ на виртуальном диске. Оставьте сетевой режим **Shared Network**. [Установка UTM](https://docs.getutm.app/installation/macos/) · [Установочные образы Debian](https://www.debian.org/distrib/)
3. В установщике Debian выберите среду **Xfce**, стандартные системные утилиты и **SSH server** для переноса ZIP и доступа из браузера macOS. Оставьте пароль root пустым, чтобы первый обычный пользователь получил доступ к `sudo`. Запомните его имя. После установки извлеките ISO в настройках VM и загрузитесь с виртуального диска.

## 2. Установить инструменты в Debian

Откройте браузер Xfce и скачайте **Linux .deb x64** для Visual Studio Code. В терминале Debian перейдите в каталог загрузок и выполните `sudo apt install ./code_…_amd64.deb`, подставив полное имя скачанного файла. Установите Git, curl, unzip и OpenSSL командой ниже. [Скачать Visual Studio Code](https://code.visualstudio.com/Download)

```bash
sudo apt update
sudo apt install git curl unzip openssl
```

По инструкции Docker добавьте официальный репозиторий APT и установите Docker Engine, Buildx и Compose plugin. Для запуска команд от обычного пользователя можно добавить его в группу `docker` и заново войти в сеанс Debian. Группа `docker` даёт полномочия уровня root внутри этой VM. [Docker Engine для Debian](https://docs.docker.com/engine/install/debian/) · [Доступ к Docker без sudo](https://docs.docker.com/engine/install/linux-postinstall/)

```bash
sudo usermod -aG docker "$(id -un)"
```

После повторного входа проверьте `docker info` и `docker compose version`. Для следующих шагов отдельная установка Node.js в Debian не требуется. Версия Node зафиксирована в Dockerfile и `.nvmrc`.

## 3. Открыть и запустить проект

Если проект уже находится в вашем GitHub, клонируйте свой репозиторий в Debian. Для переноса ZIP узнайте IPv4 виртуальной машины командой `hostname -I` в Debian. В терминале macOS выполните команду, подставив путь к архиву, имя пользователя и адрес VM:

```bash
scp "/путь/к/архиву.zip" user@VM_IP:~/grm.zip
```

В терминале Debian распакуйте архив командой `unzip ~/grm.zip -d ~/projects`. В VS Code выберите **File → Open Folder** и откройте папку, в которой лежит `docker-compose.yml`. Затем выберите **Terminal → New Terminal**.

При первом запуске создайте файл окружения. В существующей установке сохраните текущий `.env` и пароль базы данных.

```bash
cp -n .env.example .env
openssl rand -hex 24
```

В VS Code откройте `.env` и вставьте выведенное значение в `POSTGRES_PASSWORD`. Для локальной проверки оставьте `GRM_BIND_HOST=127.0.0.1`, `GRM_WEB_PORT=8080`, `APP_BASE_URL=http://localhost:8080` и `COLLECTION_ENABLED=false`. После сохранения выполните:

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose exec api npm run profiles:import
docker compose exec api npm run admin:create
curl --fail http://localhost:8080/ready
```

Команда `admin:create` на пустой базе запрашивает email, имя и пароль от 15 символов. В браузере Debian откройте `http://localhost:8080` и войдите. После импорта проверьте, что в каталоге есть 19 стандартных профилей.

## 4. Открыть приложение в браузере macOS

Если в Debian установлен SSH server, в терминале Debian выполните `hostname -I` и возьмите IPv4-адрес виртуальной машины. В терминале macOS подставьте имя Linux-пользователя и этот адрес:

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8080:127.0.0.1:8080 user@VM_IP
```

Пока команда работает, откройте `http://localhost:8080` в браузере macOS. Если порт 8080 уже занят на Mac, выберите свободный порт и используйте его в `GRM_WEB_PORT`, `APP_BASE_URL` и обеих частях параметра `-L`. Примените изменения командой `docker compose up -d --wait` в Debian.

## 5. Повседневные команды в VS Code

```bash
docker compose ps
docker compose logs -f api worker
docker compose up -d --build --wait
docker compose stop
```

После правок выполняйте сборку командой `docker compose up -d --build --wait`. Если `/ready` сообщает об ошибке, посмотрите логи `api`, `postgres` и `redis`. Для работы с GitHub применяйте SSH-ключ или безопасную авторизацию и храните `.env` за пределами коммитов.

Если локальная VM слишком медленна, используйте те же команды Compose на Windows или Linux и редактируйте исходники через VS Code. Сценарий с Linux VM описан для указанной модели и физический MacBook в проверках не использовался.


## 6. Что делать после входа

В разделе «Состояние системы» проверьте PostgreSQL, Redis и сигнал Worker. Вернитесь к [руководству владельца](00_START_RU.md), чтобы создать приглашение или включить сбор. Не закрывайте Debian и UTM, пока сайтом пользуются. Команда `docker compose stop` сохраняет данные и останавливает все сервисы. Проверьте [резервную копию](05_BACKUP_AND_RESTORE_RU.md) и перенесите архив из VM на отдельный диск или в защищённое хранилище.
