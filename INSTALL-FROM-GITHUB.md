# Установка AI B-Roll Assistant из GitHub через Codex

Эта инструкция начинается со страницы [последнего релиза](https://github.com/Erosha103/ai-broll-assistant-releases/releases/latest). Для монтажа используется локальный Codex на том Windows-компьютере, где установлен After Effects.

Монтажёр может отправить Codex одну строку.

> Установи и подключи AI B-Roll Assistant для моей версии After Effects по ссылке https://github.com/Erosha103/ai-broll-assistant-releases/releases/latest

## 1. Скачай файлы одного релиза

Открой указанную ссылку, проверь владельца и имя репозитория, сохрани тег выбранного релиза. В **Assets** возьми установочный ZIP с именем `AI-BRoll-Assistant-Windows-*.zip` и `SHA256.txt` именно из этого релиза. Вариант `Source code (zip)` содержит снимок репозитория и для установки не подходит.

ZIP и контрольная сумма доступны без аккаунта GitHub. В PowerShell можно скачать их без браузера. Если GitHub API недоступен, открой релиз в браузере и скачай оба файла из **Assets**.

```powershell
$repo = 'Erosha103/ai-broll-assistant-releases'
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ Accept = 'application/vnd.github+json' } -ErrorAction Stop
$zipAssets = @($release.assets | Where-Object { $_.name -cmatch '^AI-BRoll-Assistant-Windows-[A-Za-z0-9_.-]+\.zip$' })
$checksums = @($release.assets | Where-Object { $_.name -ceq 'SHA256.txt' })
if (-not $release.tag_name -or $release.draft -or $release.prerelease -or $zipAssets.Count -ne 1 -or $checksums.Count -ne 1) {
    throw 'В опубликованном релизе не найден однозначный установочный ZIP и SHA256.txt.'
}
$downloadDir = Join-Path ([IO.Path]::GetTempPath()) ('AI-BRoll-Release-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $downloadDir | Out-Null
$zipName = $zipAssets[0].name
foreach ($asset in @($zipAssets[0], $checksums[0])) {
    if (-not $asset.browser_download_url.StartsWith("https://github.com/$repo/releases/download/")) {
        throw 'GitHub вернул неожиданный адрес скачивания.'
    }
    Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile (Join-Path $downloadDir $asset.name) -ErrorAction Stop
}
```

## 2. Проверь ZIP и распакуй

Для браузерной загрузки подставь в `$downloadDir` каталог с двумя скачанными файлами, а в `$zipName` фактическое имя установочного ZIP. Сверь SHA‑256 для точного имени файла. При несовпадении остановись до распаковки и выясни причину.

```powershell
$zipPath = Join-Path $downloadDir $zipName
$checksumPath = Join-Path $downloadDir 'SHA256.txt'
$pattern = '^([a-fA-F0-9]{64})[ \t]+\*?' + [regex]::Escape($zipName) + '$'
$checksumLines = @(Get-Content -LiteralPath $checksumPath | Where-Object { $_ -cmatch $pattern })
if ($checksumLines.Count -ne 1) { throw 'Нет единственной контрольной суммы для выбранного ZIP.' }
$expectedHash = [regex]::Match($checksumLines[0], $pattern).Groups[1].Value
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash -ine $expectedHash) {
    throw 'Контрольная сумма ZIP не совпала.'
}
$staging = Join-Path $downloadDir 'unpacked'
if (Test-Path -LiteralPath $staging) { throw 'Выберите новый каталог распаковки.' }
Expand-Archive -LiteralPath $zipPath -DestinationPath $staging -ErrorAction Stop
$packageRoot = Join-Path $staging 'AI-BRoll-Assistant'
```

Открой `AGENTS.md` и `INSTALL-WITH-CODEX.md` из `$packageRoot`. Запусти `node .\verify-package.cjs` из этой папки. Если Node ещё отсутствует, подготовь Node.js по `docs/INSTALL-WINDOWS.md` и повтори проверку. После проверки размести файлы в постоянном каталоге с записью. Для обновления уже установленной панели следуй инструкции из ZIP по резервным копиям и сохранению настроек, моделей, проектов и входа. Каталог для Helper выбери до запуска установщика.

## 3. Установи и проверь в той же версии After Effects

- Найди `AfterFX.exe`, в котором работает монтажёр. Если установлено несколько версий и выбор неясен, уточни его. Годы 2024, 2025, 2026 и 2027 соответствуют номерам 24, 25, 26 и 27.
- Выполни `INSTALL-WITH-CODEX.md` из распакованного комплекта. Передай штатному `install-windows.ps1` точный путь через `-AfterEffectsExe` и основной номер через `-AfterEffectsMajor`. Установщик проверит выбранную версию и CEP, затем подготовит панель для этой установки. Если версия вне диапазона или требуемый CEP отсутствует, сообщи точную причину.
- Запусти тот же AE и открой **Window → Extensions → AI B-Roll Assistant**. Проверь подключение Helper, команду **Подключение → Проверить Codex** и чтение композиции. При запросе входа в ChatGPT или сторонний сервис дай монтажёру войти самостоятельно. Magnific, Pinterest и библиотека Trends используют доступы самого монтажёра.
- Сообщи тег сборки, точные версии AE и CEP, путь установки и фактически пройденные проверки. Сохрани диагностический отчёт по инструкции из ZIP, при изменении исходников сохрани патч.
