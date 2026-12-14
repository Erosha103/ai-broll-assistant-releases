# Установка на чистом Windows-компьютере

Нужен обычный PowerShell под вашей учётной записью. Администратор для самой CEP-панели не требуется. Закройте AE перед установкой. Команды выполняйте по очереди; `PS D:\...>` копировать не нужно.

Для установки с Codex используйте `INSTALL-WITH-CODEX.md` в корне пакета. Для обновления там приведён порядок сохранения правок, среды Python, кэшей моделей и входа. Для Windows 10 x64 22H2 и Windows 11 обычный путь использует Windows Codex App Server через stdio без локальной среды исполнения у модели. Конкретную версию AE выберите на шаге 4. [Совместимость Windows и After Effects](WINDOWS-COMPATIBILITY.md).

## 1. Подготовьте программы

| Компонент | Требование / проверенная среда автора |
|---|---|
| After Effects | Манифест допускает 24.x–27.x. Для 27.x установщик проверяет встроенный CEP по пути к `AfterFX.exe` |
| Node.js x64 | минимум 20; тесты сборки выполнены на 24.13.0 |
| Python x64 | код допускает 3.10–3.13; у автора 3.10.0. Для воспроизводимости начните с Python 3.10 |
| FFmpeg + FFprobe | оба доступны в PATH; у автора FFmpeg 9.0.1 |
| Google Chrome | системная установка в `C:\Program Files\Google\Chrome\Application\chrome.exe` или `C:\Program Files (x86)\Google\Chrome\Application\chrome.exe` |
| Windows Codex CLI | Требуется App Server с подтверждением отдельного профиля и отсутствия локальной среды исполнения. Пригодность установленной версии проверяет «Проверить Codex» |

`helper/login-codex.ps1` проверяет вход в отдельном профиле Windows для плагина.

Официальные источники: [Node.js](https://nodejs.org/en/download), [Python](https://www.python.org/downloads/windows/), [FFmpeg](https://ffmpeg.org/download.html), [Chrome](https://www.google.com/chrome/), [Codex CLI](https://developers.openai.com/codex/cli).

Установите FFmpeg так, чтобы папка `bin` с `ffmpeg.exe` и `ffprobe.exe` была в пользовательском PATH. После изменения PATH откройте новый PowerShell и перезапустите AE. Пользовательская установка Chrome в AppData текущим кодом автоматически не обнаруживается.

Заложите несколько гигабайт под модели и Python-зависимости и дополнительное место под видео. Практический запас 15–20 ГБ на установку и кэш разумен, но это не измеренный минимум. На CPU обработка может занимать заметное время; с 1–2 ГБ свободного диска начинать установку не стоит.

Сначала проверьте `codex.exe --version` или `codex.cmd --version` и действующую установку. Если Windows CLI отсутствует, установите его по [официальной инструкции](https://developers.openai.com/codex/cli). Версия CLI и результат проверки протокола нужны при разборе несовместимости.

## 2. Получите и проверьте файлы

При первой установке скачайте файлы через Git в постоянную папку с правом записи. Если репозиторий уже клонирован, используйте шаги обновления из [INSTALL-FROM-GITHUB.md](../INSTALL-FROM-GITHUB.md). Ниже пример пути. Выберите папку без `#` в имени.

```powershell
git clone --branch main https://github.com/Erosha103/ai-broll-assistant-releases.git 'D:\AI-BRoll-Assistant'
Set-Location -LiteralPath 'D:\AI-BRoll-Assistant'
```

```powershell
node .\verify-package.cjs
```

На этом шаге ожидается `Package integrity: OK`. Затем:

```powershell
node .\check-environment.cjs
```

До шага 3 сообщение об отсутствии `helper\.venv` нормально. Проверка не выполняет вход, не обращается к модели, не проверяет API-ключ и не запускает AE. Её успех не доказывает работу модели или панели.

## 3. Подготовьте локальную речь

```powershell
py -3.10 -m venv .\helper\.venv
```

```powershell
& .\helper\.venv\Scripts\python.exe -m pip install -r .\helper\speech\requirements.txt
```

Для локального распознавания русской и английской речи установите Whisper Turbo (large-v3-turbo, около 1,62 ГБ):

```powershell
& .\helper\.venv\Scripts\python.exe .\helper\speech\prepare-model.py --whisper-turbo
```

Для синхронизации уже готового русского текста подготовьте выравнивание:

```powershell
& .\helper\.venv\Scripts\python.exe .\helper\speech\prepare-model.py --language ru
```

Для готового английского текста:

```powershell
& .\helper\.venv\Scripts\python.exe .\helper\speech\prepare-model.py --language en
```

Выравнивание можно подготовить только для нужного языка. После загрузки веса используются локально. Silero VAD входит в зависимости Whisper Turbo.

`requirements.txt` фиксирует WhisperX 3.8.6 и faster-whisper 1.2.1. Проверенная среда автора использует torch/torchaudio 2.8.0, transformers 4.57.6, nltk 3.10.3 и numpy 2.2.6.

Русская модель обычно хранится в `%LOCALAPPDATA%\AI-BRoll-Assistant\models` либо переиспользует существующий HF-кэш. Английская — в `helper\.local\models\english`, NLTK — в `helper\.local\nltk_data`. Для уже настроенного компьютера не копируйте `.venv` с чужого ПК.

## 4. Установите панель

```powershell
$aeExe = 'C:\путь к вашей установке\Support Files\AfterFX.exe'
$aeMajor = (Get-Item -LiteralPath $aeExe).VersionInfo.ProductMajorPart
.\install-windows.ps1 -AfterEffectsExe $aeExe -AfterEffectsMajor $aeMajor
```

Подставьте путь к вашему `AfterFX.exe` из AE 2024 (24), 2025 (25), 2026 (26) или 2027 (27). При нескольких установках выберите ту, в которой монтируете. Перед копированием скрипт сверит версию AE и найдёт `CEPHtmlEngine.exe` в её каталоге. Флаг `-EnableUnsignedPanel` включает `PlayerDebugMode=1` в HKCU для всех неподписанных панелей обнаруженного CEP. Прежнее значение сохраняется в `installation-backups/cep-setting-*.json`. [Механизм Adobe CEP](https://github.com/Adobe-CEP/CEP-Resources/blob/master/CEP_12.x/Documentation/CEP%2012%20HTML%20Extension%20Cookbook.md#debugging-unsigned-extensions).

После завершения или ошибки скрипт выводит путь к отчёту `install-*.json` в `%LOCALAPPDATA%\AI-BRoll-Assistant\diagnostics\installation`. Если запись в профиль недоступна, отчёт сохраняется в `install-reports` рядом с установщиком или выводится в терминал строкой `Installation report JSON:`. Отчёт содержит идентификатор сборки, версии AE и CEP, этап и код ошибки.

При `PANEL_PROFILE_WRITE_FAILED` или `LOCAL_PROFILE_WRITE_FAILED` повторите ту же команду в сеансе с доступом к папкам своего профиля, пока AE закрыт. Если запуск внутри Codex ограничен, откройте обычный PowerShell под своей учётной записью Windows.

В открытой панели выберите **«Подключение → Журнал работы»**, укажите даты и время начала и окончания и нажмите **«Выгрузить логи»**. По умолчанию сохраняется один TXT с журналами панели и Helper, отчётами установки, отчётами Codex и их патчами. При выборе ZIP исходные файлы сохраняются раздельно внутри архива. Фильтр использует местное время Windows и включает обе выбранные минуты полностью. Отчёт установки привязан к моменту окончания попытки, отчёт Codex и его патч — к моменту сохранения отчёта.

Если политика организации блокирует PowerShell-скрипт, передайте точный текст отказа администратору для штатного утверждения или подписания скрипта. `helper/install-panel.ps1` копирует панель в `%APPDATA%\Adobe\CEP\extensions\AI-BRoll-Assistant` и создаёт `launcher-config.json` с локальными путями к Node, Helper и обнаруженному Codex. Если панель уже установлена, обёртка сначала копирует её в `%LOCALAPPDATA%\AI-BRoll-Assistant\installation-backups`. Ключи и планы не удаляются. AE может быть установлен на любом диске.

Установщик не загружает зависимости, не входит в аккаунт и не запускает AE. Не удаляйте распакованную папку после установки. Если её переместили, повторите установку из нового места.

## 5. Войдите в свой ChatGPT для runtime-Codex

Проверьте существующий вход под учётной записью Windows, которая запускает AE:

```powershell
.\helper\login-codex.ps1 -StatusOnly
```

Если CLI сообщает об отсутствии входа, запустите `.\helper\login-codex.ps1` и завершите вход владельца в браузере. Затем повторите `-StatusOnly`. Ожидается `Logged in using ChatGPT`. Скрипт выбирает приватный профиль плагина. Не копируйте чужой `auth.json`, не передавайте токены и не вызывайте `logout` для исправления плагина. API-key режим здесь не используется. Доступ к моделям и лимиты зависят от вашего аккаунта. [Официальная документация авторизации](https://developers.openai.com/codex/auth).

## 6. Откройте AE

1. Перезапустите AE, откройте **Window → Extensions → AI B-Roll Assistant**.
2. Дождитесь `Helper: подключён`. Окно терминала держать открытым не нужно.
3. Для stock-видео введите **свой** Magnific API-ключ в «Подключение» и нажмите «Сохранить ключ». Он хранится через Windows DPAPI. `API не проверен` при запуске нормально: сохранение не означает успешный сетевой запрос.
4. Создайте копию тестового AEP, сохраните её на диск и выполните [TESTING.md](TESTING.md).

Если панель отсутствует, сверьте полный номер AE, путь к `AfterFX.exe` и версию встроенного CEP. При ошибке Helper проверьте Node, `launcher-config.json`, порт 49361 и наличие прежнего Helper. Останавливайте только известный процесс плагина. В разделе «Подключение» нажмите «Проверить Codex». Для штатного входа можно запустить `helper/login-codex.ps1`. При ошибке Windows runtime прочтите `WINDOWS-COMPATIBILITY.md`. Ручной `helper/start-helper.ps1` остаётся резервным способом запуска.

Удаление: закройте AE и остановите только его Helper; удалите только установленную папку CEP. Планы/ключи/авторизация вне неё сохраняются. Не удаляйте `.codex`, проекты и медиа. Изменение `PlayerDebugMode` обратно делайте отдельно и только если другим вашим CEP-панелям оно не нужно.
