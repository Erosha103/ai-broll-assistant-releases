# AI B-Roll Assistant для Windows

Плагин для After Effects 2024, 2025, 2026 и 2027 на Windows. Установщик использует конкретный `AfterFX.exe` монтажёра. Для AE 27.x требуется встроенный CEP и проверка запуска панели в этой версии. Идентификатор версии указан в `FILES.sha256.json`. [Отчёт о проверках](BUILD-REPORT.md).

Для установки или обновления отправьте своему Codex на компьютере с After Effects одну строку.

> Установи или обнови AI B-Roll Assistant для моей версии After Effects из https://github.com/Erosha103/ai-broll-assistant-releases по инструкции INSTALL-FROM-GITHUB.md.

[Установка и обновление из GitHub](INSTALL-FROM-GITHUB.md) · [Полный промпт для Codex](PROMPT-FOR-CODEX.txt) · [Ручная установка на Windows](docs/INSTALL-WINDOWS.md)

## Что входит

- Панель CEP, скрипты AE, Helper и установщик Windows.
- Нативные Motion Graphics и [обучение по фрагментам видео](docs/reference-learning-ru.md) с раздельным утверждением приёмов и переносом базы между монтажёрами.
- [Клиентские стили Motion Graphics](docs/client-styles-ru.md). Разбор нескольких роликов, редактирование правил, история версий и перенос утверждённых стилей между установками.
- Локальное распознавание русской и английской речи через Whisper Turbo, синхронизация по готовому тексту и редактируемые субтитры. [Работа с субтитрами](docs/captions-ru.md).
- Стили «Алла» и «Елена», Montserrat, предпросмотр, замена набора титров и работа с шаблонами Essential Graphics из открытого AE-проекта.
- Поиск B-roll через Magnific, Pinterest и библиотеку клиента Trends, веб-вставки и AI-изображения через Codex App Server. Доступ к сервисам определяется учётной записью монтажёра.

Веса Whisper Turbo и выравнивания загружаются на компьютере монтажёра. Для B-roll используется собственный вход ChatGPT и доступы монтажёра к нужным сервисам.
