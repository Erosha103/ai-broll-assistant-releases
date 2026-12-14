param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Encrypt', 'Decrypt')]
    [string]$Mode
)

$ErrorActionPreference = 'Stop'

try {
    # The value arrives through stdin. It must never be a command-line argument.
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $inputValue = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrEmpty($inputValue)) { throw 'Empty input' }

    if ($Mode -eq 'Encrypt') {
        $secureValue = ConvertTo-SecureString -String $inputValue -AsPlainText -Force
        # Without -Key, Windows PowerShell protects this for the current Windows user via DPAPI.
        [Console]::Out.Write((ConvertFrom-SecureString -SecureString $secureValue))
    }
    else {
        $secureValue = ConvertTo-SecureString -String $inputValue
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
        try {
            [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr))
        }
        finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
    }
}
catch {
    # The original exception may contain input data. Do not echo it to logs.
    [Console]::Error.Write('Windows secret storage is unavailable.')
    exit 1
}
