# Совместимость Windows и After Effects

Панель и модельный процесс запускаются отдельно. Для приёмки нужно открыть панель в конкретной сборке AE, прочитать композицию и проверить собственный Codex монтажёра в разделе «Подключение».

| Компонент | Условия |
|---|---|
| Windows 10 x64 22H2 (сборка 19045) и Windows 11 x64 | Windows Helper запускает Windows Codex App Server через stdio. Для обычной установки нужен CLI с поддержкой диалога без локальной среды исполнения |
| After Effects 2024, 24.x | Входит в диапазон манифеста. Установщик выбирает CEP 11 |
| After Effects 2025, 25.x | Входит в диапазон манифеста. Установщик выбирает CEP 12. Версию 25 передайте через `-AfterEffectsMajor 25` |
| After Effects 2026, 26.x | Входит в диапазон манифеста. Установщик выбирает CEP 12 через `-AfterEffectsMajor 26`. Для AE 2026 Adobe указывает требования к Windows 11 по конкретной сборке |
| After Effects 2027, 27.x | Передайте `-AfterEffectsMajor 27 -AfterEffectsExe <путь к AfterFX.exe>`. Установщик проверяет версию AE и читает версию CEP из этой установки. Подтвердите открытие панели на этом ПК |

Для AE 2024 и 2025 Adobe указывает Windows 10 22H2 или более новую Windows. Adobe связывает AE 25.0 с CEP 12. Совпадение версии ОС и диапазона AE позволяет начать проверку на компьютере монтажёра. [Требования AE 2024](https://helpx.adobe.com/after-effects/desktop/get-started/technical-requirements/2024.html), [требования AE 2025](https://helpx.adobe.com/after-effects/desktop/get-started/technical-requirements/2025.html), [требования AE 2026](https://helpx.adobe.com/after-effects/desktop/get-started/technical-requirements/2026.html), [матрица Adobe CEP](https://github.com/Adobe-CEP/CEP-Resources/blob/master/CEP_12.x/Documentation/CEP%2012%20HTML%20Extension%20Cookbook.md#applications-integrated-with-cep).

Для AE 2027 проверьте системные требования Adobe и наличие CEP в конкретной установке. [Требования AE 27](https://helpx.adobe.com/after-effects/desktop/get-started/technical-requirements/system-requirements.html), [план Adobe по CEP](https://blog.developer.adobe.com/en/publish/2026/09/investing-in-the-future-of-creative-cloud-extensibility-uxp-comes-to-our-flagship-applications).

## Обычная установка

1. Выполните инструкцию `INSTALL-WITH-CODEX.md` из корня ZIP. При обновлении используйте прежнюю постоянную папку Helper с сохранением пользовательских изменений и моделей.
2. `node check-environment.cjs` проверяет видимость Windows CLI и исполняемых зависимостей. После закрытия AE установите панель из постоянной папки для нужной версии AE. Установщик записывает найденные абсолютные пути в `launcher-config.json`, чтобы CEP не зависел от устаревшего PATH уже открытого AE.
3. Выполните `.\helper\login-codex.ps1 -StatusOnly`. Если вход через ChatGPT отсутствует в профиле Helper, выполните `.\helper\login-codex.ps1` и дайте владельцу войти в браузере. Обычный Codex и Helper могут иметь разные состояния входа. [Авторизация Codex](https://developers.openai.com/codex/auth).
4. В целевом AE откройте панель и нажмите «Подключение → Проверить Codex». Для нативного режима проверьте `backend=native-no-environment`, `executionEnvironmentDisabled=true`, `permissionProfileVerified=true`, `authMode=chatgpt` и `runtimeSafe=true`. У такого диалога отсутствует локальная среда исполнения. Значение `sandboxProbeVerified=false` ожидаемо. Сведения о проверке модели, доступности веб-поиска и реальном импорте в AE фиксируйте при выполнении соответствующих операций. [Протокол App Server](https://developers.openai.com/codex/app-server).

## Если проверка остановилась

- При отсутствии CLI сравните расположение установленного Windows Codex с `codexPath` установленной панели. Проверьте вывод его `--version` и переустановите панель из прежней постоянной папки после исправления пути.
- При несовместимом протоколе или неподтверждённой конфигурации сохраните точный код ошибки, версию CLI и результаты проверки. Для модельного запроса требуется положительное подтверждение профиля и отсутствия локальной среды. Изменения доступа к корню диска, сети или оболочке для этого не требуются.
- Если в прежней установке вручную меняли приватный `config.toml`, сохраните копию. При `CODEX_CONFIG_UNTRUSTED` сравните содержимое с конфигурацией, которой управляет `helper/codex-app-server.js`. Не пересылайте хранилище входа и токены.
- Для нативного режима в корне приватного `%USERPROFILE%\.ai-broll-assistant\codex-home` должны отсутствовать `AGENTS.md`, `AGENTS.override.md` и `environments.toml`. Они могут добавить инструкции или изменить настройку среды. Если диагностика обнаружила такой файл, оставьте его содержимое и метаданные на месте и сообщите владельцу путь. Установщик и Helper его не редактируют и не удаляют. Это требование относится только к приватному профилю плагина. Пользовательские инструкции обычного Codex и проектный `AGENTS.md` могут использоваться установочным агентом.
- Параметры совместимости исполняемого файла Windows относятся к запуску приложений. Выбор среды исполнения происходит в протоколе App Server. При установке в Windows 10 и 11 настраивается профиль диалога, без установки Ubuntu или песочницы elevated.
- При обновлении установки с прежним WSL2 штатный запуск переходит на Windows CLI. Файл `codex-runtime.json` текущим Helper игнорируется. Старые файлы сохраняются для отката всей предыдущей версии.
