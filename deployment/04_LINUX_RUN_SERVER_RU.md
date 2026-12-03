# Установка и запуск на Linux

Используйте обычный терминал Linux. В Debian или Ubuntu сначала установите **Docker Engine**, **Buildx** и **Docker Compose plugin** по инструкции для своей системы. Для работы без `sudo` используйте настройки доступа Docker. При добавлении себя в группу `docker` нужно заново войти в сеанс. Эта группа даёт полномочия уровня root на Linux-хосте. [Docker на Debian](https://docs.docker.com/engine/install/debian/) · [Docker на Ubuntu](https://docs.docker.com/engine/install/ubuntu/) · [Настройка доступа](https://docs.docker.com/engine/install/linux-postinstall/)

## 1. Откройте папку проекта

Распакуйте ZIP через файловый менеджер или командой `unzip`. Откройте терминал в распакованной папке. Команда `ls -a` должна показать `docker-compose.yml` и `.env.example`. Проверьте, что команды `docker version` и `docker compose version` работают.

## 2. Создайте настройки при первой установке

```bash
cp -n .env.example .env
openssl rand -hex 24
```

Откройте `.env` в текстовом редакторе и вставьте выведенную строку после `POSTGRES_PASSWORD=`. Без пробелов, кавычек и дополнительных знаков. Оставьте `COLLECTION_ENABLED=false`. Сохраните файл. При обновлении готовой установки не заменяйте существующий пароль базы.

## 3. Запустите и проверьте

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
docker compose exec api npm run profiles:import
docker compose exec api npm run admin:create
```

Первая сборка может занять несколько минут. Введите email, имя и пароль администратора от 15 символов. Введённые символы скрыты. Откройте `http://localhost:8080` в браузере на этом компьютере. Для проверки готовности выполните `curl --fail http://localhost:8080/ready`. После импорта в каталоге должны появиться 19 профилей.

Если у Linux-сервера нет рабочего стола и SSH уже настроен, откройте терминал на своём компьютере и выполните `ssh -N -L 127.0.0.1:8080:127.0.0.1:8080 user@SERVER_IP`, подставив свои данные. Пока терминал открыт, проверяйте сайт по тому же адресу в своём браузере.

Для остановки используйте `docker compose stop`. Для диагностики выполните `docker compose logs --tail=80 api worker web backup`. Продолжите с [настройкой пользователей](00_START_RU.md), [проверкой резервного копирования](05_BACKUP_AND_RESTORE_RU.md) и [HTTPS](03_USER_ACCESS_AND_GO_LIVE_RU.md), если сайт нужен с других компьютеров.
