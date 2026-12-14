$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$panelSource = Join-Path $projectRoot 'extension\AI-BRoll-Assistant'
$helperScript = Join-Path $PSScriptRoot 'server.js'
$nodeCommand = Get-Command node.exe -ErrorAction Stop
$nodePath = (Resolve-Path -LiteralPath $nodeCommand.Source).Path
$majorVersion = [int]((& $nodePath --version).TrimStart('v').Split('.')[0])
if ($majorVersion -lt 20) { throw 'Node.js 20 or newer is required.' }

$targetRoot = Join-Path $env:APPDATA 'Adobe\CEP\extensions'
$panelTarget = Join-Path $targetRoot 'AI-BRoll-Assistant'
New-Item -ItemType Directory -Path $panelTarget -Force | Out-Null
Copy-Item -Path (Join-Path $panelSource '*') -Destination $panelTarget -Recurse -Force
& (Join-Path $PSScriptRoot 'install-caption-fonts.ps1') -PanelPath $panelTarget

# Only executable paths are stored here. Never put API keys or session tokens in this file.
$config = [ordered]@{
    schemaVersion = 1
    nodePath = $nodePath
    helperScriptPath = (Resolve-Path -LiteralPath $helperScript).Path
}
$config.codexBackend = 'native-no-environment'
$codexPath = & $nodePath -e 'try { process.stdout.write(require(process.argv[1]).resolveCodexExecutable().path); } catch (_) { process.exitCode = 2; }' (Join-Path $PSScriptRoot 'codex-app-server.js')
if ($LASTEXITCODE -eq 0 -and $codexPath) { $config.codexPath = ([string]$codexPath).Trim() }
else { Write-Warning 'Native Codex CLI was not found. Install Codex CLI for Windows or supply its executable path and repeat setup.' }
$configPath = Join-Path $panelTarget 'launcher-config.json'
[System.IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Compress),
    [System.Text.UTF8Encoding]::new($false))

Write-Host "Panel installed: $panelTarget"
Write-Host 'Helper auto-start is configured. Restart After Effects to load the updated panel.'
