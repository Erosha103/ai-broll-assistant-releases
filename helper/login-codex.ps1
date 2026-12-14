param([switch]$StatusOnly)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$module = Join-Path $PSScriptRoot 'codex-app-server.js'
$launchJson = & $node -e 'const m=require(process.argv[1]); process.stdout.write(JSON.stringify({path:m.resolveCodexExecutable().path,home:m.DEFAULT_CODEX_HOME}));' $module
if ($LASTEXITCODE -ne 0) { throw 'Codex CLI could not be found. Install the CLI and rerun this script.' }
$launch = $launchJson | ConvertFrom-Json
$previousCodexHome = $env:CODEX_HOME
try {
    $env:CODEX_HOME = $launch.home
    if (-not $StatusOnly) {
        & $launch.path login
        if ($LASTEXITCODE -ne 0) { throw 'Codex login did not finish successfully.' }
    }
    & $launch.path login status
    if ($LASTEXITCODE -ne 0) { throw 'ChatGPT login is not confirmed for the plugin profile.' }
} finally {
    $env:CODEX_HOME = $previousCodexHome
}
