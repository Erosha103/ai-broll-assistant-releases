# Установка и обновление AI B-Roll Assistant из GitHub

Работайте в локальном Codex на Windows-компьютере с After Effects. Источник обновлений — ветка `main` публичного репозитория [Erosha103/ai-broll-assistant-releases](https://github.com/Erosha103/ai-broll-assistant-releases). Для скачивания через Git аккаунт GitHub не нужен.

> Установи или обнови AI B-Roll Assistant для моей версии After Effects из https://github.com/Erosha103/ai-broll-assistant-releases по инструкции INSTALL-FROM-GITHUB.md.

## Получите файлы через Git

1. Найдите действующий Helper по `helperScriptPath` из `%APPDATA%\Adobe\CEP\extensions\AI-BRoll-Assistant\launcher-config.json`. Проверьте, установлен ли Git для Windows. Сохраните работу и закройте After Effects перед обновлением действующей установки.
2. При первой установке или переходе со старой сборки выберите новую постоянную папку с доступом на запись. Сохраните прежнюю папку Helper до проверки новой установки. Клонируйте репозиторий, указав выбранный путь вместо примера.

   ```powershell
   git clone --branch main https://github.com/Erosha103/ai-broll-assistant-releases.git 'D:\AI-BRoll-Assistant'
   Set-Location -LiteralPath 'D:\AI-BRoll-Assistant'
   ```

3. При последующих обновлениях откройте уже установленную Git-копию. Сверьте `git remote get-url origin` с репозиторием выше, проверьте `git branch --show-current` и `git status --short`. Для чистой `main` выполните `git pull --ff-only origin main`. При локальных правках или расхождении истории сначала сохраните правки отдельным патчем и проверьте обновление в отдельной копии. Если перенос правок конфликтует с обновлением, покажите монтажёру конкретные файлы и согласуйте решение.
4. Из корня Git-копии выполните `git rev-parse HEAD` и `node .\verify-package.cjs`. Зафиксируйте коммит и `buildId` из `FILES.sha256.json`. Если Node отсутствует, установите его по [инструкции для Windows](docs/INSTALL-WINDOWS.md) и повторите проверку. Для версии с локальными правками сначала проверьте чистую копию исходного коммита.

## Обновите панель After Effects

Следуйте [INSTALL-WITH-CODEX.md](INSTALL-WITH-CODEX.md). Даже после успешного `git pull` нужно запустить `install-windows.ps1`, поскольку After Effects читает панель из каталога CEP в профиле Windows. Передайте точный путь к `AfterFX.exe`. Номера версий для AE 2024–2027 — 24, 25, 26 и 27.

При первом переходе на Git сохраните настройки и входы из профиля Windows. Если в прежнем Helper есть `helper\.local\models` и `helper\.local\nltk_data`, перенесите нужные файлы моделей и NLTK в соответствующие папки новой установки, сохранив оригиналы. Среду `helper\.venv` создайте в новом каталоге по инструкции. При дальнейшем `git pull` среда Python и кэши остаются в той же папке. Хранилище моделей в `%LOCALAPPDATA%` и кэш Hugging Face можно использовать повторно.

После установки откройте ту же версию AE. В **Window → Extensions → AI B-Roll Assistant** проверьте подключение Helper, чтение композиции и **«Подключение → Проверить Codex»**. При входе в сервис монтажёр авторизуется в своей учётной записи. Зафиксируйте коммит, версию AE, версию CEP и результат проверки по инструкции к установщику.
