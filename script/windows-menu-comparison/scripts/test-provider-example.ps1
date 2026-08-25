param(
    [string]$ElectronSource = (
        [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\.."))
    ),
    [string]$ElectronOutput = "C:\eb\src\out\MenuVariantsV3\BuiltIn",
    [string]$DynwinrtRepo = $(if ($env:DYNWINRT_REPO) {
        $env:DYNWINRT_REPO
    } else {
        "C:\s\dynwinrt"
    }),
    [Parameter(Mandatory)][string]$WindowsAppSdkDir,
    [int]$TimeoutSeconds = 90
)

$ErrorActionPreference = "Stop"
$workspace = Split-Path -Parent $PSScriptRoot
$appSource = Join-Path $workspace "provider-demo"
$stageRoot = Join-Path $ElectronOutput "windows-ui-provider-example"
$appRoot = Join-Path $stageRoot "resources\app"
$diagnosticsPath = Join-Path $stageRoot "diagnostics.json"
$electronExe = Join-Path $ElectronOutput "electron.exe"
$stagedElectronExe = Join-Path $stageRoot "provider-example.exe"
$chromiumRoot = Split-Path -Parent $ElectronSource
$runtimeFiles = @(
    "chrome_100_percent.pak",
    "chrome_200_percent.pak",
    "d3dcompiler_47.dll",
    "dxcompiler.dll",
    "dxil.dll",
    "ffmpeg.dll",
    "icudtl.dat",
    "libEGL.dll",
    "libGLESv2.dll",
    "resources.pak",
    "snapshot_blob.bin",
    "v8_context_snapshot.bin",
    "vk_swiftshader.dll",
    "vk_swiftshader_icd.json",
    "vulkan-1.dll"
)

function Assert-File([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required file is missing: $Path"
    }
}

function Assert-Directory([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        throw "Required directory is missing: $Path"
    }
}

function New-HardLinkFile([string]$Source, [string]$Destination) {
    Assert-File $Source
    New-Item -ItemType Directory -Path (Split-Path -Parent $Destination) `
        -Force | Out-Null
    New-Item -ItemType HardLink -Path $Destination -Target $Source |
        Out-Null
}

if (
    Test-Path -LiteralPath (
        Join-Path $ElectronSource `
            "patches\chromium\feat_add_pretranslate_callback_to_windows_message_pump.patch"
    )
) {
    throw "The dynwinrt-only branch must not contain the Chromium pretranslate patch"
}
$patchList = Get-Content (
    Join-Path $ElectronSource "patches\chromium\.patches"
) -Raw
if ($patchList -match "pretranslate_callback_to_windows_message_pump") {
    throw "The dynwinrt-only branch still registers the Chromium pretranslate patch"
}

$pretranslateFiles = @(
    "base/message_loop/message_pump_win.cc",
    "base/message_loop/message_pump_win.h",
    "base/task/current_thread.cc",
    "base/task/current_thread.h"
)
$pretranslateStatus = @(
    git -C $chromiumRoot status --short -- $pretranslateFiles
)
if ($LASTEXITCODE -ne 0) {
    throw "Unable to inspect Chromium pretranslate source state"
}
if ($pretranslateStatus.Count -ne 0) {
    throw "Chromium pretranslate source changes are still present: $pretranslateStatus"
}

Assert-File $electronExe
Assert-File (Join-Path $appSource "main.cjs")
Assert-File (Join-Path $appSource "package.json")
Assert-File (Join-Path $appSource "windows-ui-provider.cjs")
Assert-Directory (Join-Path $workspace "generated")
Assert-File (Join-Path $DynwinrtRepo "bindings\js\package.json")
Assert-Directory (Join-Path $DynwinrtRepo "bindings\js\dist")
Assert-Directory (Join-Path $workspace "node_modules\koffi")
Assert-Directory (
    Join-Path $workspace "node_modules\@koromix\koffi-win32-x64"
)
foreach ($file in $runtimeFiles) {
    Assert-File (Join-Path $ElectronOutput $file)
}
Assert-File (Join-Path $ElectronOutput "resources\default_app.asar")
Assert-File (Join-Path $ElectronOutput "locales\en-US.pak")
$bootstrap = Join-Path $WindowsAppSdkDir `
    "bin\x64\Microsoft.WindowsAppRuntime.Bootstrap.dll"
Assert-File $bootstrap

if (Test-Path -LiteralPath $stageRoot) {
    Remove-Item -LiteralPath $stageRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $stageRoot -Force | Out-Null
New-HardLinkFile -Source $electronExe -Destination $stagedElectronExe
foreach ($file in $runtimeFiles) {
    New-HardLinkFile -Source (Join-Path $ElectronOutput $file) `
        -Destination (Join-Path $stageRoot $file)
}
New-HardLinkFile `
    -Source (Join-Path $ElectronOutput "resources\default_app.asar") `
    -Destination (Join-Path $stageRoot "resources\default_app.asar")
New-HardLinkFile -Source (Join-Path $ElectronOutput "locales\en-US.pak") `
    -Destination (Join-Path $stageRoot "locales\en-US.pak")
$currentLocale = "$((Get-UICulture).Name).pak"
$currentLocaleSource = Join-Path $ElectronOutput "locales\$currentLocale"
if (
    $currentLocale -ne "en-US.pak" -and
    (Test-Path -LiteralPath $currentLocaleSource -PathType Leaf)
) {
    New-HardLinkFile -Source $currentLocaleSource `
        -Destination (Join-Path $stageRoot "locales\$currentLocale")
}
New-Item -ItemType Directory -Path $appRoot -Force | Out-Null
Copy-Item (Join-Path $appSource "main.cjs") $appRoot
Copy-Item (Join-Path $appSource "package.json") $appRoot
Copy-Item (Join-Path $appSource "windows-ui-provider.cjs") $appRoot
Copy-Item (Join-Path $workspace "generated") $appRoot -Recurse

$installedDynwinrt = Join-Path $appRoot "node_modules\@microsoft\dynwinrt"
New-Item -ItemType Directory -Path $installedDynwinrt -Force | Out-Null
Copy-Item (Join-Path $DynwinrtRepo "bindings\js\package.json") `
    $installedDynwinrt
Copy-Item (Join-Path $DynwinrtRepo "bindings\js\dist") `
    $installedDynwinrt -Recurse

$installedNodeModules = Join-Path $appRoot "node_modules"
New-Item -ItemType Directory -Path $installedNodeModules -Force | Out-Null
Copy-Item (Join-Path $workspace "node_modules\koffi") `
    $installedNodeModules -Recurse
$koromixRoot = Join-Path $installedNodeModules "@koromix"
New-Item -ItemType Directory -Path $koromixRoot -Force | Out-Null
Copy-Item (
    Join-Path $workspace "node_modules\@koromix\koffi-win32-x64"
) $koromixRoot -Recurse

$winappBin = Join-Path $appRoot ".winapp\bin\x64"
New-Item -ItemType Directory -Path $winappBin -Force | Out-Null
Copy-Item $bootstrap $winappBin

$startInfo = [Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $stagedElectronExe
$startInfo.UseShellExecute = $false
$startInfo.Environment["ELECTRON_WINDOWS_UI_PROVIDER_DIAGNOSTICS"] = `
    $diagnosticsPath
$startInfo.Environment["ELECTRON_WINUI_PROVIDER_TEST"] = "1"
$process = [Diagnostics.Process]::Start($startInfo)
try {
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        $process.Kill($true)
        throw "Provider example timed out after $TimeoutSeconds seconds"
    }
    if ($process.ExitCode -ne 0) {
        throw "Provider example exited with code $($process.ExitCode)"
    }
} finally {
    $process.Dispose()
}

Assert-File $diagnosticsPath
$diagnostics = Get-Content $diagnosticsPath -Raw | ConvertFrom-Json
if ($diagnostics.status -ne "PASS") {
    throw "Provider example failed: $($diagnostics.error)"
}
if (
    $diagnostics.provider.winuiMenuBarCount -ne 1 -or
    $diagnostics.replacement.electronViewsRendererActive -ne $false -or
    $diagnostics.replacement.electronViewsRendererInstantiated -ne $false -or
    $diagnostics.replacement.nativeMenuAttachmentAttemptCount -ne 0 -or
    $diagnostics.replacement.nativeMenuAttachmentCount -ne 0 -or
    $diagnostics.acceleratorInvocations -ne 1 -or
    $diagnostics.altFocusEntryCount -lt 1 -or
    $diagnostics.chromiumPretranslateRequired -ne $false
) {
    throw "Provider replacement invariants failed"
}

$diagnostics
