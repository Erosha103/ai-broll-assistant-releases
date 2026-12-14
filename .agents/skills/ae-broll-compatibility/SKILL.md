---
name: ae-broll-compatibility
description: Diagnose the AI B-Roll Assistant Windows CEP panel in the exact After Effects installation, including AE 2025, 2026 and 2027. Use when the panel is missing or its Helper or JSX bridge fails.
---

# Совместимость AI B-Roll Assistant с After Effects

Работай с каталогом, где лежат `FILES.sha256.json`, `helper` и `extension`. Это навык для Codex, который устанавливает плагин. Монтажный runtime-Codex эту инструкцию не использует.

Начни с `docs/WINDOWS-COMPATIBILITY.md`. Передай путь к конкретному `AfterFX.exe` через `-AfterEffectsExe` и его основной номер 24, 25, 26 или 27 через `-AfterEffectsMajor`. Для AE 27.x установщик проверяет обязательное наличие CEP в выбранной установке. Для неподписанной панели заранее объясни владельцу область действия флага.

Windows 10 x64 22H2 и Windows 11 используют Windows Codex App Server через stdio без локальной среды исполнения у модели. Проверь действующую авторизацию через `helper/login-codex.ps1 -StatusOnly`. Текущий установщик и Helper используют Windows CLI при наличии старого файла выбора WSL2. Старые файлы сохраняются для архива предыдущей установки. Диагностика Codex и чтение композиции через CEP/JSX — два отдельных теста.

## Сначала локализуй сбой

Проверь целостность исходного ZIP до правок и сохрани исходный комплект. Запиши точную версию целевого AE из Help → About или `AfterFX.exe` → `VersionInfo.ProductVersion`. Имя папки может не совпадать с версией. Если открыты несколько копий AE, уточни, какую тестирует владелец. Текущий официальный диапазон этого пакета проверяй по манифесту и отчёту сборки.

1. **Панели нет в меню.** Проверь `extension/AI-BRoll-Assistant/CSXS/manifest.xml`, блок `ExecutionEnvironment → HostList → Host Name="AEFT"`. Диапазон `[24.0,28.0)` допускает 24.x–27.x. `RequiredRuntime` 11.0 задаёт минимальную версию CEP. Сопоставь манифест с полным номером AE и проверь запуск панели в этой установке.
2. **Целевой AE всё ещё не видит неподписанную панель.** Сверь `AfterFX.exe`, продуктовую версию его `CEPHtmlEngine.exe` и пользовательский ключ HKCU. Корневой установщик выбирает `CSXS.<номер CEP>` по этому файлу. Параметр `-EnableUnsignedPanel` включает `PlayerDebugMode` с ведома владельца и сохраняет прежнее значение в `installation-backups/cep-setting-*.json`. Флаг действует на все неподписанные CEP-расширения этой версии текущего пользователя.
3. **Панель видна, Helper не подключается.** Смотри `helper/install-panel.ps1` и `extension/AI-BRoll-Assistant/js/launcher.js`. Установленная копия находится в `%APPDATA%\Adobe\CEP\extensions\AI-BRoll-Assistant`. В её `launcher-config.json` проверь существование двух абсолютных путей, `nodePath` и `helperScriptPath`. Helper запускается внешним Node ≥20, а CEP использует встроенный Node. Старый Helper может пережить перезапуск AE. Проверь владельца `127.0.0.1:49361` и анонимный `/health`. Файлы сессии и их токены для проверки не нужны. Завершать можно лишь подтверждённый старый процесс плагина без текущих операций.
4. **Helper подключён, композиция не читается.** Смотри `extension/AI-BRoll-Assistant/js/cep-bridge.js` и `extension/AI-BRoll-Assistant/jsx/host.jsx`. Установи, какой JSX-вызов падает и с какой ошибкой. Вноси правку в этот участок только при воспроизводимом сбое. Ошибки Python, Magnific и авторизации Codex диагностируй по `docs/INSTALL-WINDOWS.md` и `docs/TESTING.md`.

## Адаптация и проверка

- Правь исходники в отдельной рабочей копии после подтверждения нужной версии владельцем. Для панели, отсутствующей в AE 25.x или 26.x, начни с диапазона `AEFT` и выбора версии CEP установщиком. Переустанови через штатный скрипт после сохранения проекта и закрытия AE. Изменение комплекта ожидаемо меняет его хэши. Хэши исходного ZIP оставь для проверки исходника, а правки задокументируй отдельно.
- Открой конкретный AE и `Window → Extensions → AI B-Roll Assistant`. Подтверди запуск Helper, чтение активной композиции и выбранного слоя. На копии AEP проверь одну разрешённую вставку, её повторное чтение, отсутствие дубля и повторное открытие панели. Если доступен также AE 24.x, повтори открытие и автоподключение там. Проверь, что планы, авторизация и журналы сохранились. Реальное тестирование и результаты проверки исходников фиксируй отдельно.
- Если причина в окружении, правь окружение. Сохраняй проверки изоляции Codex, учётных записей и валидаторы AE. При отсутствии GUI сообщи, что совместимость конкретного AE пока не подтверждена.
- При откате используй резервную копию панели из `%LOCALAPPDATA%\AI-BRoll-Assistant\installation-backups`, сохранив также текущую копию для диагностики. Если менялся пользовательский флаг Adobe, восстанови его прежнее состояние по согласованию с владельцем. Не трогай его AEP, медиа, планы, ключи и данные входа.

Документация Adobe: [матрица CEP и After Effects 25.0](https://github.com/Adobe-CEP/CEP-Resources/blob/master/CEP_12.x/Documentation/CEP%2012%20HTML%20Extension%20Cookbook.md#applications-integrated-with-cep), [запуск неподписанных расширений CEP 12](https://github.com/Adobe-CEP/CEP-Resources/blob/master/CEP_12.x/Documentation/CEP%2012%20HTML%20Extension%20Cookbook.md#debugging-unsigned-extensions).
