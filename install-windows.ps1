param(
    [switch]$EnableUnsignedPanel,
    [int]$AfterEffectsMajor = 0,
    [string]$AfterEffectsExe
)

$ErrorActionPreference = 'Stop'
$report = [ordered]@{
    schemaVersion = 1
    attemptId = [Guid]::NewGuid().ToString('N')
    buildId = $null
    startedAt = [DateTime]::UtcNow.ToString('o')
    finishedAt = $null
    status = 'failed'
    stage = 'platform'
    errorCode = $null
    requestedAeMajor = if ($PSBoundParameters.ContainsKey('AfterEffectsMajor')) { $AfterEffectsMajor } else { $null }
    aeMajor = $null
    aeVersion = $null
    cepMajor = $null
    cepVersion = $null
    cepVersionSource = $null
    panelBackupCreated = $false
    editorBackupCreated = $false
    editorBackupVerified = $false
    panelInstallerCompleted = $false
    unsignedPanelRequested = $EnableUnsignedPanel.IsPresent
    unsignedPanelSettingWritten = $false
    profileWriteTarget = $null
}

function Get-ReportProductVersion($VersionInfo) {
    $version = $VersionInfo.ProductVersion
    if ($version -match '^\d{1,5}(?:\.\d{1,5}){1,3}(?: \(Build \d{1,8}\))?$') { return $version }
    if ($VersionInfo.ProductMajorPart -gt 0 -and $null -ne $VersionInfo.ProductMinorPart) {
        return "$($VersionInfo.ProductMajorPart).$($VersionInfo.ProductMinorPart).$($VersionInfo.ProductBuildPart).$($VersionInfo.ProductPrivatePart)"
    }
}

function Test-InstallWrite([string]$Directory) {
    New-Item -ItemType Directory -Path $Directory -Force | Out-Null
    $probe = Join-Path $Directory ('.aibroll-write-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $stream = [IO.File]::Open($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.WriteByte(0) }
    finally {
        $stream.Dispose()
        Remove-Item -LiteralPath $probe -ErrorAction Stop
    }
}

try {
    $inventory = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'FILES.sha256.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($inventory.buildId -is [string] -and $inventory.buildId -match '^[A-Za-z0-9_-]{1,100}$') {
        $report.buildId = $inventory.buildId
    }
} catch { # The installer may also be run directly from a checkout.
}

try {
    $failureCode = 'UNSUPPORTED_PLATFORM'
    if ($env:OS -ne 'Windows_NT') { throw 'This package supports Windows only.' }

    $report.stage = 'after_effects'
    $targetExe = $null
    if ($AfterEffectsExe) {
        $failureCode = 'AE_TARGET_UNREADABLE'
        $targetExe = Get-Item -LiteralPath $AfterEffectsExe
        if ($targetExe.PSIsContainer -or $targetExe.Name -ine 'AfterFX.exe') {
            $failureCode = 'AE_TARGET_INVALID'
            throw '-AfterEffectsExe must point to the target installation''s AfterFX.exe.'
        }
        $actualMajor = $targetExe.VersionInfo.ProductMajorPart
        $report.aeMajor = $actualMajor
        $report.aeVersion = Get-ReportProductVersion $targetExe.VersionInfo
        if ($actualMajor -notin @(24,25,26,27)) {
            $failureCode = 'AE_VERSION_UNSUPPORTED'
            throw "After Effects $($targetExe.VersionInfo.ProductVersion) is outside the package range (24.x-27.x)."
        }
    }

    if ($null -ne $report.requestedAeMajor -and $AfterEffectsMajor -notin @(24,25,26,27)) {
        $failureCode = 'AE_VERSION_UNSUPPORTED'
        throw 'Supported -AfterEffectsMajor values are 24, 25, 26 and 27.'
    }
    if ($targetExe) {
        if ($AfterEffectsMajor -and $AfterEffectsMajor -ne $actualMajor) {
            $failureCode = 'AE_VERSION_MISMATCH'
            throw "The requested AE $AfterEffectsMajor.x does not match AfterFX.exe ($($targetExe.VersionInfo.ProductVersion))."
        }
        $AfterEffectsMajor = $actualMajor
    } elseif ($AfterEffectsMajor -eq 0) {
        $failureCode = 'AE_TARGET_UNRESOLVED'
        $versions = @(Get-ChildItem -Path 'HKLM:\SOFTWARE\Adobe\After Effects',
            'HKCU:\SOFTWARE\Adobe\After Effects' -ErrorAction SilentlyContinue |
            Where-Object { $_.PSChildName -match '^(24|25|26|27)(\.|$)' } |
            ForEach-Object { [int]($_.PSChildName.Split('.')[0]) } | Sort-Object -Unique)
        if ($versions.Count -ne 1) {
            throw 'Select the intended After Effects installation with -AfterEffectsExe.'
        }
        $AfterEffectsMajor = $versions[0]
    }
    $report.aeMajor = $AfterEffectsMajor
    if ($AfterEffectsMajor -eq 27 -and -not $targetExe) {
        $failureCode = 'AE_EXE_REQUIRED'
        throw 'AE 27.x requires -AfterEffectsExe to verify CEP in the actual target installation.'
    }

    $report.stage = 'cep'
    if ($targetExe) {
        $failureCode = 'CEP_NOT_FOUND'
        $enginePath = Join-Path $targetExe.DirectoryName 'CEPHtmlEngine\CEPHtmlEngine.exe'
        if (-not (Test-Path -LiteralPath $enginePath -PathType Leaf)) {
            $enginePath = Join-Path $targetExe.DirectoryName 'CEPHtmlEngine.exe'
        }
        if (-not (Test-Path -LiteralPath $enginePath -PathType Leaf)) {
            throw "CEPHtmlEngine.exe was not found next to AfterFX.exe $($targetExe.VersionInfo.ProductVersion). Installation stopped."
        }
        $failureCode = 'CEP_VERSION_UNSUPPORTED'
        $engine = Get-Item -LiteralPath $enginePath
        $report.cepMajor = $engine.VersionInfo.ProductMajorPart
        $report.cepVersion = Get-ReportProductVersion $engine.VersionInfo
        $report.cepVersionSource = 'executable'
        if ($report.cepMajor -lt 11) { throw 'The target installation does not report a compatible CEP runtime (11 or newer).' }
        Write-Host "Target AE $($targetExe.VersionInfo.ProductVersion), CEP $($engine.VersionInfo.ProductVersion): $($targetExe.FullName)"
    } else {
        $report.cepMajor = if ($AfterEffectsMajor -ge 25) { 12 } else { 11 }
        $report.cepVersionSource = 'legacy_mapping'
    }

    $report.stage = 'dependencies'
    $failureCode = 'NODE_NOT_FOUND'
    $nodeCommand = Get-Command node.exe -ErrorAction Stop
    $failureCode = 'NODE_VERSION_UNREADABLE'
    $nodeVersion = (& $nodeCommand.Source --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.') { throw 'Cannot determine Node.js version.' }
    if ([int]$Matches[1] -lt 20) {
        $failureCode = 'NODE_VERSION_UNSUPPORTED'
        throw 'Node.js 20 or newer is required.'
    }

    $report.stage = 'application_state'
    $failureCode = 'AE_RUNNING'
    if (Get-Process AfterFX -ErrorAction SilentlyContinue) { throw 'Save your project and close After Effects before installing.' }

    $report.stage = 'package'
    $failureCode = 'PACKAGE_INCOMPLETE'
    $installer = Join-Path $PSScriptRoot 'helper\install-panel.ps1'
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw 'Get the complete installation files from the GitHub repository before installing.' }

    $report.stage = 'profile_access'
    $failureCode = 'PANEL_PROFILE_WRITE_FAILED'
    $report.profileWriteTarget = 'APPDATA_CEP'
    try {
        $panelRoot = Join-Path $env:APPDATA 'Adobe\CEP\extensions'
        $target = Join-Path $panelRoot 'AI-BRoll-Assistant'
        $hasPrevious = Test-Path -LiteralPath $target
        Test-InstallWrite $(if ($hasPrevious) { $target } else { $panelRoot })
    } catch {
        throw 'Cannot write to the current user''s APPDATA CEP panel directory. Run the same installer in a PowerShell session with access to this Windows profile, with After Effects closed.'
    }

    $failureCode = 'LOCAL_PROFILE_WRITE_FAILED'
    $report.profileWriteTarget = 'LOCALAPPDATA_DIAGNOSTICS'
    try {
        $localRoot = Join-Path $env:LOCALAPPDATA 'AI-BRoll-Assistant'
        Test-InstallWrite (Join-Path $localRoot 'diagnostics\installation')
        if ($hasPrevious -or $EnableUnsignedPanel) {
            $report.profileWriteTarget = 'LOCALAPPDATA_BACKUP'
            $backupRoot = Join-Path $localRoot 'installation-backups'
            Test-InstallWrite $backupRoot
        }
    } catch {
        throw 'Cannot write installation diagnostics or backups to the current user''s LOCALAPPDATA. Run the same installer in a PowerShell session with access to this Windows profile, with After Effects closed.'
    }
    $report.profileWriteTarget = $null

    $report.stage = 'backup'
    $failureCode = 'PANEL_BACKUP_FAILED'
    if ($hasPrevious) {
        $backup = Join-Path $backupRoot ('panel-' + [Guid]::NewGuid().ToString('N'))
        Copy-Item -LiteralPath $target -Destination $backup -Recurse -ErrorAction Stop
        $report.panelBackupCreated = $true
        Write-Host "Previous panel backed up: $backup"
    }

    $report.stage = 'editor_backup'
    $failureCode = 'EDITOR_BACKUP_FAILED'
    $saveEditor = Join-Path $PSScriptRoot 'backup-editor-data.ps1'
    $editorBackup = & $saveEditor
    $report.editorBackupCreated = [bool]$editorBackup
    $report.stage = 'panel'
    $failureCode = 'PANEL_INSTALL_FAILED'
    & $installer
    $report.panelInstallerCompleted = $true
    if ($editorBackup) {
        $report.stage = 'editor_verify'
        $failureCode = 'EDITOR_VERIFY_FAILED'
        & $saveEditor -Verify $editorBackup
        $report.editorBackupVerified = $true
    }
    if ($EnableUnsignedPanel) {
        $report.stage = 'cep_settings'
        $failureCode = 'CEP_SETTING_FAILED'
        $key = "HKCU:\Software\Adobe\CSXS.$($report.cepMajor)"
        $before = Get-ItemProperty -LiteralPath $key -Name PlayerDebugMode -ErrorAction SilentlyContinue
        $recordRoot = Join-Path $env:LOCALAPPDATA 'AI-BRoll-Assistant\installation-backups'
        New-Item -ItemType Directory -Path $recordRoot -Force | Out-Null
        $record = Join-Path $recordRoot ('cep-setting-' + [Guid]::NewGuid().ToString('N') + '.json')
        [ordered]@{ key = $key; valueExisted = $null -ne $before;
            previousValue = if ($before) { $before.PlayerDebugMode } else { $null } } |
            ConvertTo-Json | Set-Content -LiteralPath $record -Encoding UTF8
        if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key | Out-Null }
        New-ItemProperty -Path $key -Name PlayerDebugMode -Value '1' -PropertyType String -Force | Out-Null
        $report.unsignedPanelSettingWritten = $true
        Write-Host "Unsigned CEP panels enabled for the current Windows user (CSXS.$($report.cepMajor))."
    } else {
        Write-Host 'Unsigned-panel setting unchanged. Read docs/INSTALL-WINDOWS.md if the panel does not appear.'
    }
    $report.status = 'completed'
    $report.stage = 'completed'
    Write-Host 'Installation finished. Keep this installation folder at its current location.'
    Write-Host "Open AE $AfterEffectsMajor.x > Window > Extensions > AI B-Roll Assistant."
    Write-Host 'In the panel, open Connection > Check Codex to verify the runtime for this Windows account.'
} catch {
    $report.errorCode = $failureCode
    throw
} finally {
    $report.finishedAt = [DateTime]::UtcNow.ToString('o')
    $json = $report | ConvertTo-Json
    $savedReport = $false
    $destinations = @(Join-Path $PSScriptRoot 'install-reports')
    if ($env:LOCALAPPDATA) {
        $destinations = @((Join-Path $env:LOCALAPPDATA 'AI-BRoll-Assistant\diagnostics\installation')) + $destinations
    }
    foreach ($reportFolder in $destinations) {
        try {
            New-Item -ItemType Directory -Path $reportFolder -Force | Out-Null
            $reportPath = Join-Path $reportFolder "install-$($report.attemptId).json"
            [IO.File]::WriteAllText($reportPath, $json)
            Write-Host "Installation report: $reportPath"
            $savedReport = $true
            break
        } catch { # Try the extracted package if the Windows profile is read-only.
        }
    }
    if (-not $savedReport) {
        Write-Warning 'Could not save the installation report to disk.'
        Write-Host "Installation report JSON: $($report | ConvertTo-Json -Compress)"
    }
}
