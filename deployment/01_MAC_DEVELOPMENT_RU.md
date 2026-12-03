# Инструкция: разработка на MacBook Air 13-inch 2017

## 1. Важное ограничение именно этой модели

По официальной таблице Apple MacBook Air (13-inch, 2017; Model Identifier `MacBookAir7,2`) максимально совместим с **macOS Monterey**. Docker Desktop for Mac в актуальной документации поддерживает только текущий крупный выпуск macOS и два предыдущих. Поэтому нельзя рассчитывать, что актуальный Docker Desktop будет официально поддерживаться на этом Mac. Visual Studio Code также ограничивает поддержку версиями macOS, для которых Apple выпускает обновления безопасности; последняя совместимая с ноутбуком Monterey может оказаться слишком старой для последнего VS Code.

**Рекомендуемая схема:** Mac — редактор, Git и работа с Claude Code; Docker, PostgreSQL, Redis и полное интеграционное тестирование — на Windows-ноутбуке. Позже Windows заменяется Linux-сервером.

Официальные страницы:
- Apple model support: https://support.apple.com/en-us/102869
- Docker Desktop Mac requirements: https://docs.docker.com/desktop/setup/install/mac-install/
- VS Code requirements: https://code.visualstudio.com/docs/supporting/requirements

## 2. Проверить macOS и процессор

Откройте **Applications → Utilities → Terminal** и выполните:

```bash
sw_vers
uname -m
system_profiler SPHardwareDataType
```

Для MacBook Air 2017 ожидается Intel `x86_64`. Запишите версию macOS и объём RAM.

## 3. Установить/проверить Git

```bash
git --version
```

Если Git отсутствует, установите Apple Command Line Tools:

```bash
xcode-select --install
```

После установки снова проверьте `git --version`.

Настройте Git (используйте свои имя и email):

```bash
git config --global user.name "Your Name"
git config --global user.email "your-email@example.com"
git config --global init.defaultBranch main
```

Для GitHub предпочтителен SSH-ключ или официальный GitHub credential manager/безопасная авторизация. Не вставляйте Personal Access Token в исходники или URL репозитория.

## 4. Visual Studio Code

1. Откройте официальную страницу: https://code.visualstudio.com/Download
2. Проверьте раздел требований для macOS.
3. Если текущая версия не поддерживает macOS Monterey, не пытайтесь обходить системные проверки случайными модификациями. Используйте совместимую архивную версию VS Code из официального архива Microsoft, если она доступна и подходит для вашей системы, либо работайте на актуальном редакторе/IDE на удалённом Windows/Linux-хосте.
4. Учитывайте, что старая версия VS Code может не получать исправления безопасности и обновления расширений. Не открывайте ей недоверенные проекты.
5. После установки откройте папку проекта через **File → Open Folder**. Если доступна команда `code`, можно выполнить `code .`.

Рекомендуемые расширения для совместимой версии VS Code:
- ESLint;
- Prettier;
- Prisma;
- Docker (только для просмотра/удалённой работы, если поддерживается);
- GitLens (по желанию);
- Remote - SSH (только если версия расширения совместима с VS Code на Monterey).

## 5. Получить проект из GitHub

Когда Claude Code создаст новый репозиторий и владелец отправит его в GitHub:

```bash
mkdir -p ~/Projects
cd ~/Projects
git clone <YOUR_GITHUB_REPOSITORY_URL>
cd <REPOSITORY_FOLDER>
```

Открыть в VS Code:

```bash
code .
```

Если `code` не найден, используйте File → Open Folder и укажите папку репозитория.

Для последующих обновлений:

```bash
git status
git pull
```

Для отправки своих изменений — работать в отдельной ветке, commit и push. Не помещать `.env`, дампы БД, отчёты пользователей и секреты в Git.

## 6. Роль Mac в запуске проекта

На этом Mac рекомендуется выполнять:
- редактирование TypeScript/React/NestJS;
- работу с Markdown-документацией;
- Git commit/push/pull;
- просмотр тестов и результатов CI;
- анализ Claude Code.

Полный backend stack лучше запускать на Windows-ноутбуке, пока не проверена совместимость актуальных контейнерных инструментов с macOS Monterey.

## 7. Запуск тестов на Windows удалённо

Простой вариант:
1. На Mac изменить код.
2. Выполнить `git add`, `git commit`, `git push`.
3. На Windows выполнить `git pull`.
4. Пересобрать контейнеры командой из Windows-инструкции.
5. Смотреть результаты тестов в терминале Windows или GitHub Actions.

Более продвинутый вариант — Remote SSH в VS Code к Windows или Linux хосту. Для этого на удалённом компьютере нужен SSH server, а совместимость Remote SSH с установленной версией VS Code на Mac следует проверить отдельно.

## 8. Если хочется запускать Node.js на Mac

Новая система проектируется так, чтобы Node.js и зависимости работали внутри контейнеров. Поэтому для базовой разработки устанавливать Node.js на Mac необязательно.

Если нужно запускать только lint/typecheck/unit tests локально, Claude Code должен указать зафиксированную версию Node.js и package manager в `.nvmrc`/`package.json`/lock-файле. Устанавливать Node можно с официального сайта https://nodejs.org/en/download, но сначала убедитесь, что выбранная версия поддерживает macOS и архитектуру Intel данного ноутбука.

## 9. Чего не делать на Mac

- Не пытаться сделать Monterey production-сервером.
- Не хранить production `.env` в GitHub.
- Не запускать одновременно тяжёлые сборки и несколько тестовых контейнеров, если RAM ограничена.
- Не считать локальное редактирование доказательством успешного развёртывания на Windows/Linux.
