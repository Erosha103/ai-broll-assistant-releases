$ErrorActionPreference = 'Stop'
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    Write-Error 'Node.js 20 or newer is required. Install Node.js and try again.'
    exit 1
}

$versionText = (& $nodeCommand.Source --version).TrimStart('v')
$majorVersion = [int]($versionText.Split('.')[0])
if ($majorVersion -lt 20) {
    Write-Error "Node.js 20 or newer is required. Found $versionText."
    exit 1
}

$nodeScript = Join-Path $PSScriptRoot 'server.js'

$localData = $env:LOCALAPPDATA
if (-not $localData) { $localData = Join-Path $env:USERPROFILE 'AppData\Local' }
$storedKey = Join-Path $localData 'AI-BRoll-Assistant\magnific-key.dpapi'
if ([string]::IsNullOrWhiteSpace($env:MAGNIFIC_API_KEY) -and -not (Test-Path -LiteralPath $storedKey)) {
    Write-Host 'Enter your private Magnific API key. Input is hidden and not saved to a file.'
    $secureKey = Read-Host 'Magnific API key' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
    try {
        $env:MAGNIFIC_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ([string]::IsNullOrWhiteSpace($env:MAGNIFIC_API_KEY)) {
        Write-Error 'No API key was entered.'
        exit 1
    }
}

try {
    & $nodeCommand.Source $nodeScript
    exit $LASTEXITCODE
}
finally {
    # The key was only passed through this process environment to Node.
    Remove-Item Env:\MAGNIFIC_API_KEY -ErrorAction SilentlyContinue
}
