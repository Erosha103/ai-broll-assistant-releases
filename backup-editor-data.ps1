# Called before panel replacement and again for read-only verification.
# Never include this private backup in logs, support bundles or the checkout.
param([string]$Verify)
$ErrorActionPreference = 'Stop'
if (Get-Process AfterFX -ErrorAction SilentlyContinue) { throw 'Close After Effects before backing up CEP storage.' }
$profileRoot = Join-Path $env:LOCALAPPDATA 'AI-BRoll-Assistant'
$styleRoot = if ($env:AIBROLL_STYLE_ROOT) { $env:AIBROLL_STYLE_ROOT } else { Join-Path $profileRoot 'client-styles' }
$learningRoot = if ($env:AIBROLL_LEARNING_ROOT) { $env:AIBROLL_LEARNING_ROOT } else { Join-Path $profileRoot 'reference-learning' }
$base = Join-Path $profileRoot 'editor-data-backups'
$copy = if ($Verify) { $Verify } else { Join-Path $base ([Guid]::NewGuid().ToString('N')) }
$inventory = Join-Path $copy 'SHA256.json'
$hashes = [ordered]@{}

function Save-EditorFile([string]$Source, [string]$Relative) {
    if (-not (Test-Path -LiteralPath $Source)) { return }
    $item = Get-Item -LiteralPath $Source -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected editor data file or link. Inspect the old installation first.'
    }
    $destination = Join-Path $copy $Relative
    if (-not $Verify) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
        [IO.File]::Copy($item.FullName, $destination, $false)
    }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $item.FullName).Hash
    if (-not $hash -or (Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash -ne $hash) {
        throw 'Editor settings differ from the backup. Keep AE closed and inspect both copies.'
    }
    $hashes[$Relative] = $hash
}
function Save-PanelStorage([string]$Path, [string]$Relative) {
    if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Linked CEP storage requires a manual backup.'
    }
    foreach ($child in Get-ChildItem -LiteralPath $Path -Force) {
        $next = Join-Path $Relative $child.Name
        if ($child.PSIsContainer) { Save-PanelStorage $child.FullName $next }
        else { Save-EditorFile $child.FullName $next }
    }
}
Save-EditorFile (Join-Path $styleRoot 'library.json') 'client-styles\library.json'
Save-EditorFile (Join-Path $learningRoot 'approved\catalog.json') 'reference-learning\approved\catalog.json'
# Only the extension's own Local Storage. Ignore other panels, cookies and browser profiles.
$locations = @((Join-Path $env:LOCALAPPDATA 'Temp'), $env:TEMP, $env:TMP) | Where-Object { $_ } | Select-Object -Unique
$seen = @{}
$index = 0
foreach ($location in $locations) {
    $index++
    $cache = Join-Path $location 'cep_cache'
    if (-not (Test-Path -LiteralPath $cache -PathType Container)) { continue }
    foreach ($panel in Get-ChildItem -LiteralPath $cache -Directory -Filter 'AEFT_*_com.aibroll.assistant.panel') {
        if ($panel.Name -notmatch '^AEFT_[0-9.]+_com\.aibroll\.assistant\.panel$' -or $seen[$panel.FullName]) { continue }
        $seen[$panel.FullName] = $true
        $storage = Join-Path $panel.FullName 'Local Storage'
        if (Test-Path -LiteralPath $storage -PathType Container) {
            Save-PanelStorage $storage "cep-$index\$($panel.Name)\Local Storage"
        }
    }
}
if ($Verify) {
    $before = Get-Content -LiteralPath $inventory -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($field in $before.PSObject.Properties) {
        if ($hashes[$field.Name] -ne $field.Value) { throw 'Editor data missing or changed after installation.' }
    }
    Write-Host "Editor data verified: $($hashes.Count) files"
} elseif ($hashes.Count) {
    [IO.File]::WriteAllText($inventory, ($hashes | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    Write-Host "Private editor backup: $copy"
    return $copy
} else {
    Write-Host 'No existing client library, approved catalog or CEP Local Storage found in standard locations.'
}
