param(
    [string]$ElectronSource = (
        [IO.Path]::GetFullPath(
            (Join-Path $PSScriptRoot "..\..\..")
        )
    ),
    [string]$BuiltInOutput = "C:\eb\src\out\MenuVariants\BuiltIn",
    [string]$NativeOutput = "C:\eb\src\out\MenuVariants\NativeCppWinUI",
    [Parameter(Mandatory)][string]$WindowsAppSdkDir,
    [string]$WindowsSdkPath = "C:\eb\sdk28000",
    [string]$WindowsSdkVersion = "10.0.28000.0",
    [string]$VisualStudioPath = (
        "C:\Program Files\Microsoft Visual Studio\18\Enterprise"
    ),
    [string]$VisualStudioVersion = "2026"
)

$ErrorActionPreference = "Stop"

function Convert-ToGnPath {
    param([Parameter(Mandatory)][string]$Path)
    return [IO.Path]::GetFullPath($Path).Replace("\", "\\")
}

function Write-Args {
    param(
        [Parameter(Mandatory)][string]$Output,
        [Parameter(Mandatory)][bool]$Native
    )
    New-Item -ItemType Directory -Path $Output -Force | Out-Null
    $args = @(
        'import("//electron/build/args/testing.gn")',
        '',
        "visual_studio_path = `"$(Convert-ToGnPath $VisualStudioPath)`"",
        "visual_studio_version = `"$VisualStudioVersion`"",
        "windows_sdk_path = `"$(Convert-ToGnPath $WindowsSdkPath)`"",
        "windows_sdk_version = `"$WindowsSdkVersion`"",
        'wdk_path = "C:\\Program Files (x86)\\Windows Kits\\10"',
        "enable_native_cpp_winui_menu = $($Native.ToString().ToLowerInvariant())",
        'electron_application_menu_link_map = true',
        "electron_winappsdk_dir = `"$(Convert-ToGnPath $WindowsAppSdkDir)`""
    )
    Set-Content -LiteralPath (Join-Path $Output "args.gn") `
        -Value ($args -join [Environment]::NewLine) -Encoding utf8
}

foreach ($path in @(
    (Join-Path $ElectronSource "BUILD.gn"),
    (Join-Path $WindowsAppSdkDir "bin\x64\Microsoft.WindowsAppRuntime.Bootstrap.dll"),
    $WindowsSdkPath,
    $VisualStudioPath
)) {
    if (-not (Test-Path -LiteralPath $path)) {
        throw "Required build input is missing: $path"
    }
}

Push-Location (Split-Path -Parent $ElectronSource)
try {
    Write-Args -Output $BuiltInOutput -Native $false
    Write-Args -Output $NativeOutput -Native $true

    & gn gen $BuiltInOutput
    if ($LASTEXITCODE -ne 0) { throw "BuiltIn gn gen failed." }
    & gn gen $NativeOutput
    if ($LASTEXITCODE -ne 0) { throw "Native gn gen failed." }

    & autoninja -C $BuiltInOutput electron
    if ($LASTEXITCODE -ne 0) { throw "BuiltIn Electron build failed." }
    & autoninja -C $NativeOutput electron
    if ($LASTEXITCODE -ne 0) { throw "Native Electron build failed." }
} finally {
    Pop-Location
}

[pscustomobject]@{
    builtIn = Join-Path $BuiltInOutput "electron.exe"
    nativeCppWinUI = Join-Path $NativeOutput "electron.exe"
    builtInSha256 = (
        Get-FileHash (Join-Path $BuiltInOutput "electron.exe") -Algorithm SHA256
    ).Hash
    nativeSha256 = (
        Get-FileHash (Join-Path $NativeOutput "electron.exe") -Algorithm SHA256
    ).Hash
}

