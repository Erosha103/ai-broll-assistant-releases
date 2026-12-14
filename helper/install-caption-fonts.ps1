param([Parameter(Mandatory = $true)][string]$PanelPath)

$ErrorActionPreference = 'Stop'
$registryPath = 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts'
$systemRegistry = 'HKLM:\Software\Microsoft\Windows NT\CurrentVersion\Fonts'
$fontFolder = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Fonts'
$faces = [ordered]@{
    'Montserrat Medium Italic (TrueType)' = 'Montserrat-MediumItalic.ttf'
    'Montserrat SemiBold (TrueType)' = 'Montserrat-SemiBold.ttf'
}

if (-not ('CaptionFontRegistration' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CaptionFontRegistration {
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
    public static extern int AddFontResource(string path);
    [DllImport("user32.dll")]
    public static extern IntPtr SendNotifyMessage(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam);
}
'@
}

if (-not (Test-Path -LiteralPath $registryPath)) { New-Item -Path $registryPath | Out-Null }
New-Item -ItemType Directory -Path $fontFolder -Force | Out-Null
$userFonts = Get-ItemProperty -LiteralPath $registryPath
$systemFonts = Get-ItemProperty -LiteralPath $systemRegistry
$changed = $false
foreach ($entry in $faces.GetEnumerator()) {
    $existing = $userFonts.PSObject.Properties[$entry.Key].Value
    if (-not $existing) {
        $systemFont = $systemFonts.PSObject.Properties[$entry.Key].Value
        if ($systemFont) {
            if (-not [IO.Path]::IsPathRooted($systemFont)) { $systemFont = Join-Path $env:WINDIR "Fonts\$systemFont" }
            if (Test-Path -LiteralPath $systemFont -PathType Leaf) { continue }
        }
    }
    if ($existing -and (Test-Path -LiteralPath $existing -PathType Leaf)) { continue }

    $source = Join-Path $PanelPath "fonts\$($entry.Value)"
    $target = Join-Path $fontFolder $entry.Value
    if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
        Copy-Item -LiteralPath $source -Destination $target
    }
    if ([CaptionFontRegistration]::AddFontResource($target) -lt 1) {
        throw "Windows could not register the font $target."
    }
    New-ItemProperty -LiteralPath $registryPath -Name $entry.Key -PropertyType String -Value $target -Force | Out-Null
    $changed = $true
}
if ($changed) {
    [void][CaptionFontRegistration]::SendNotifyMessage([IntPtr]0xffff, 0x001d, [UIntPtr]::Zero, [IntPtr]::Zero)
}
