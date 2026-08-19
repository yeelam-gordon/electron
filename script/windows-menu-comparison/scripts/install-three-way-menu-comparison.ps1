param(
    [string]$ElectronRuntimeOutput = "C:\eb\src\out\Testing",
    [string]$BuiltInOutput = "C:\eb\src\out\MenuVariantsV3\BuiltIn",
    [string]$NativeOutput = "C:\eb\src\out\MenuVariantsV3\NativeCppWinUI",
    [string]$InstallRoot = (
        Join-Path $env:LOCALAPPDATA "DynWinRT Electron Comparison"
    ),
    [string]$DynwinrtRepo = $(if ($env:DYNWINRT_REPO) {
        $env:DYNWINRT_REPO
    } else {
        "C:\s\dynwinrt"
    }),
    [switch]$SkipLaunch
)

$ErrorActionPreference = "Stop"
$workspace = Split-Path -Parent $PSScriptRoot
$comparisonSource = Join-Path $workspace "comparison-app"
$providerSource = Join-Path $workspace "provider-demo\windows-ui-provider.cjs"
$dynwinrtSource = Join-Path $DynwinrtRepo "bindings\js"
$sharedRuntimeRoot = Join-Path $InstallRoot "SharedRuntime"
$shortcutRoot = Join-Path $env:APPDATA `
    "Microsoft\Windows\Start Menu\Programs\DynWinRT Electron Comparison"
$manifestPath = Join-Path $InstallRoot "three-way-install-manifest.json"

Add-Type -AssemblyName System.Drawing
$variantSpecs = @(
    [ordered]@{
        Id = "built-in"
        Directory = "BuiltIn"
        Executable = "DynWinRTElectronBuiltIn.exe"
        ExecutableSource = Join-Path $BuiltInOutput "electron.exe"
        Package = Join-Path $comparisonSource "three-way-built-in-package.json"
        Icon = "built-in.ico"
        IconText = "B"
        IconColor = [System.Drawing.Color]::FromArgb(0, 103, 192)
        IncludeProvider = $false
        IncludeBootstrap = $false
    },
    [ordered]@{
        Id = "js-lazy"
        Directory = "WinUILazy"
        Executable = "DynWinRTElectronWinUILazy.exe"
        ExecutableSource = Join-Path $BuiltInOutput "electron.exe"
        Package = Join-Path $comparisonSource "three-way-winui-lazy-package.json"
        Icon = "winui-lazy.ico"
        IconText = "JS"
        IconColor = [System.Drawing.Color]::FromArgb(95, 70, 180)
        IncludeProvider = $true
        IncludeBootstrap = $false
    },
    [ordered]@{
        Id = "native-cpp"
        Directory = "NativeCppWinUI"
        Executable = "DynWinRTElectronNativeCppWinUI.exe"
        ExecutableSource = Join-Path $NativeOutput "electron.exe"
        Package = Join-Path $comparisonSource "three-way-native-cpp-package.json"
        Icon = "native-cpp-winui.ico"
        IconText = "C++"
        IconColor = [System.Drawing.Color]::FromArgb(0, 120, 90)
        IncludeProvider = $false
        IncludeBootstrap = $true
    }
)

if (-not ("ThreeWayMenuIconNative" -as [type])) {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ThreeWayMenuIconNative {
    [DllImport("user32.dll")]
    public static extern bool DestroyIcon(IntPtr handle);
}
"@
}

function Assert-File {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required file is missing: $Path"
    }
}

function Assert-Directory {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        throw "Required directory is missing: $Path"
    }
}

function New-HardLinkFile {
    param([string]$Source, [string]$Destination)
    Assert-File $Source
    New-Item -ItemType Directory -Path (Split-Path -Parent $Destination) `
        -Force | Out-Null
    if (Test-Path -LiteralPath $Destination) {
        Remove-Item -LiteralPath $Destination -Force
    }
    New-Item -ItemType HardLink -Path $Destination -Target $Source |
        Out-Null
}

function Copy-FileExact {
    param([string]$Source, [string]$Destination)
    Assert-File $Source
    New-Item -ItemType Directory -Path (Split-Path -Parent $Destination) `
        -Force | Out-Null
    Copy-Item -LiteralPath $Source -Destination $Destination -Force
}

function Copy-TreeExact {
    param([string]$Source, [string]$Destination)
    Assert-Directory $Source
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    foreach ($directory in Get-ChildItem -LiteralPath $Source -Directory -Recurse) {
        $relative = [IO.Path]::GetRelativePath($Source, $directory.FullName)
        New-Item -ItemType Directory -Path (Join-Path $Destination $relative) `
            -Force | Out-Null
    }
    foreach ($file in Get-ChildItem -LiteralPath $Source -File -Recurse) {
        $relative = [IO.Path]::GetRelativePath($Source, $file.FullName)
        Copy-FileExact -Source $file.FullName `
            -Destination (Join-Path $Destination $relative)
    }
}

function New-DirectoryJunction {
    param([string]$Path, [string]$Target)
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -LiteralPath $Path -Force
    }
    New-Item -ItemType Junction -Path $Path -Target $Target | Out-Null
}

function Stop-InstalledProcesses {
    $roots = @(
        $variantSpecs |
            ForEach-Object { Join-Path $InstallRoot $_.Directory }
    )
    $processes = @(
        Get-CimInstance Win32_Process |
            Where-Object {
                $path = $_.ExecutablePath
                $path -and @(
                    $roots | Where-Object {
                        $path.StartsWith(
                            "$_\",
                            [StringComparison]::OrdinalIgnoreCase
                        )
                    }
                ).Count -gt 0
            }
    )
    foreach ($process in $processes) {
        try {
            $runtime = Get-Process -Id $process.ProcessId
            [void]$runtime.CloseMainWindow()
        } catch {
        }
    }
    if ($processes.Count) {
        Start-Sleep -Seconds 2
    }
    foreach ($process in $processes) {
        if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) {
            Stop-Process -Id $process.ProcessId -Force
        }
    }
    if ($processes.Count) {
        Start-Sleep -Milliseconds 750
    }
    return ,@($processes | Select-Object ProcessId,Name,ExecutablePath)
}

function New-ComparisonIcon {
    param(
        [string]$Path,
        [string]$Text,
        [System.Drawing.Color]$Background
    )
    $bitmap = [System.Drawing.Bitmap]::new(64, 64)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $fontSize = if ($Text.Length -gt 1) { 21 } else { 30 }
    $font = [System.Drawing.Font]::new(
        "Segoe UI", $fontSize, [System.Drawing.FontStyle]::Bold,
        [System.Drawing.GraphicsUnit]::Pixel
    )
    $brush = [System.Drawing.SolidBrush]::new(
        [System.Drawing.Color]::White
    )
    try {
        $graphics.SmoothingMode =
            [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.Clear($Background)
        $format = [System.Drawing.StringFormat]::new()
        try {
            $format.Alignment = [System.Drawing.StringAlignment]::Center
            $format.LineAlignment = [System.Drawing.StringAlignment]::Center
            $graphics.DrawString(
                $Text, $font, $brush,
                [System.Drawing.RectangleF]::new(0, 0, 64, 61), $format
            )
        } finally {
            $format.Dispose()
        }
        $handle = $bitmap.GetHicon()
        try {
            $icon = [System.Drawing.Icon]::FromHandle($handle)
            $stream = [IO.File]::Create($Path)
            try {
                $icon.Save($stream)
            } finally {
                $stream.Dispose()
                $icon.Dispose()
            }
        } finally {
            [void][ThreeWayMenuIconNative]::DestroyIcon($handle)
        }
    } finally {
        $brush.Dispose()
        $font.Dispose()
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

function Get-TreeBytes {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return [int64]0 }
    return [int64](
        Get-ChildItem -LiteralPath $Path -Recurse -File |
            Measure-Object -Property Length -Sum
    ).Sum
}

function Get-HashRecord {
    param([string]$Path, [string]$Base)
    $item = Get-Item -LiteralPath $Path
    return [ordered]@{
        path = [IO.Path]::GetFullPath($Path)
        relativePath = if ($Base) {
            [IO.Path]::GetRelativePath($Base, $Path).Replace("\", "/")
        } else {
            $null
        }
        bytes = [int64]$item.Length
        sha256 = (Get-FileHash $Path -Algorithm SHA256).Hash
    }
}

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

Assert-Directory $comparisonSource
Assert-File (Join-Path $comparisonSource "main-three-way.cjs")
Assert-File $providerSource
Assert-Directory (Join-Path $workspace "generated")
Assert-Directory (Join-Path $workspace "shared")
Assert-Directory (Join-Path $workspace "Assets")
Assert-Directory (Join-Path $dynwinrtSource "dist")
foreach ($spec in $variantSpecs) {
    Assert-File $spec.ExecutableSource
    Assert-File $spec.Package
}
foreach ($file in $runtimeFiles) {
    Assert-File (Join-Path $ElectronRuntimeOutput $file)
}
Assert-File (Join-Path $ElectronRuntimeOutput "resources\default_app.asar")
Assert-File (Join-Path $NativeOutput "Microsoft.WindowsAppRuntime.Bootstrap.dll")

$stoppedProcesses = @(Stop-InstalledProcesses)
New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
foreach ($name in @("BuiltIn","WinUILazy","NativeCppWinUI","SharedRuntime")) {
    $path = Join-Path $InstallRoot $name
    if (Test-Path -LiteralPath $path) {
        Remove-Item -LiteralPath $path -Recurse -Force
    }
}

$sharedLocales = Join-Path $sharedRuntimeRoot "locales"
New-Item -ItemType Directory -Path $sharedLocales -Force | Out-Null
$localeNames = @("en-US.pak", "$((Get-UICulture).Name).pak") |
    Select-Object -Unique
foreach ($localeName in $localeNames) {
    $source = Join-Path $ElectronRuntimeOutput "locales\$localeName"
    if (Test-Path -LiteralPath $source -PathType Leaf) {
        New-HardLinkFile -Source $source `
            -Destination (Join-Path $sharedLocales $localeName)
    }
}
Assert-File (Join-Path $sharedLocales "en-US.pak")

$installed = [ordered]@{}
foreach ($spec in $variantSpecs) {
    $root = Join-Path $InstallRoot $spec.Directory
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    foreach ($file in $runtimeFiles) {
        New-HardLinkFile -Source (Join-Path $ElectronRuntimeOutput $file) `
            -Destination (Join-Path $root $file)
    }
    $executable = Join-Path $root $spec.Executable
    New-HardLinkFile -Source $spec.ExecutableSource `
        -Destination $executable
    New-DirectoryJunction -Path (Join-Path $root "locales") `
        -Target $sharedLocales

    $resources = Join-Path $root "resources"
    $appDirectory = Join-Path $resources "app"
    New-Item -ItemType Directory -Path $appDirectory -Force | Out-Null
    New-HardLinkFile `
        -Source (Join-Path $ElectronRuntimeOutput `
            "resources\default_app.asar") `
        -Destination (Join-Path $resources "default_app.asar")
    Copy-FileExact `
        -Source (Join-Path $comparisonSource "main-three-way.cjs") `
        -Destination (Join-Path $appDirectory "main.cjs")
    Copy-FileExact -Source $spec.Package `
        -Destination (Join-Path $appDirectory "package.json")
    Copy-TreeExact -Source (Join-Path $workspace "shared") `
        -Destination (Join-Path $appDirectory "shared")
    Copy-TreeExact -Source (Join-Path $workspace "Assets") `
        -Destination (Join-Path $appDirectory "Assets")

    if ($spec.IncludeProvider) {
        Copy-FileExact -Source $providerSource `
            -Destination (Join-Path $appDirectory "windows-ui-provider.cjs")
        Copy-TreeExact -Source (Join-Path $workspace "generated") `
            -Destination (Join-Path $appDirectory "generated")
        $winappBin = Join-Path $appDirectory ".winapp\bin\x64"
        New-Item -ItemType Directory -Path $winappBin -Force | Out-Null
        Copy-FileExact `
            -Source (Join-Path $NativeOutput `
                "Microsoft.WindowsAppRuntime.Bootstrap.dll") `
            -Destination (Join-Path $winappBin `
                "Microsoft.WindowsAppRuntime.Bootstrap.dll")
        $installedDynwinrt = Join-Path $appDirectory `
            "node_modules\@microsoft\dynwinrt"
        Copy-FileExact -Source (Join-Path $dynwinrtSource "package.json") `
            -Destination (Join-Path $installedDynwinrt "package.json")
        Copy-TreeExact -Source (Join-Path $dynwinrtSource "dist") `
            -Destination (Join-Path $installedDynwinrt "dist")
        Copy-TreeExact -Source (Join-Path $workspace "node_modules\koffi") `
            -Destination (Join-Path $appDirectory "node_modules\koffi")
        Copy-TreeExact `
            -Source (Join-Path $workspace `
                "node_modules\@koromix\koffi-win32-x64") `
            -Destination (Join-Path $appDirectory `
                "node_modules\@koromix\koffi-win32-x64")
    }
    if ($spec.IncludeBootstrap) {
        Copy-FileExact `
            -Source (Join-Path $NativeOutput `
                "Microsoft.WindowsAppRuntime.Bootstrap.dll") `
            -Destination (Join-Path $root `
                "Microsoft.WindowsAppRuntime.Bootstrap.dll")
    }

    $iconPath = Join-Path $root $spec.Icon
    New-ComparisonIcon -Path $iconPath -Text $spec.IconText `
        -Background $spec.IconColor
    $installed[$spec.Id] = [ordered]@{
        id = $spec.Id
        root = $root
        executable = $executable
        executableSha256 = (
            Get-FileHash $executable -Algorithm SHA256
        ).Hash
        executableBytes = (Get-Item $executable).Length
        main = Join-Path $appDirectory "main.cjs"
        mainSha256 = (
            Get-FileHash (Join-Path $appDirectory "main.cjs") `
                -Algorithm SHA256
        ).Hash
        package = Join-Path $appDirectory "package.json"
        packageSha256 = (
            Get-FileHash (Join-Path $appDirectory "package.json") `
                -Algorithm SHA256
        ).Hash
        icon = $iconPath
        appPayloadBytes = Get-TreeBytes $appDirectory
        installDirectoryBytes = Get-TreeBytes $root
    }
}

if (
    $installed["built-in"].executableSha256 -ne
        $installed["js-lazy"].executableSha256
) {
    throw "BuiltIn and JS Lazy must use the same current Electron binary"
}
if (
    $installed["built-in"].executableSha256 -eq
        $installed["native-cpp"].executableSha256
) {
    throw "Native C++ must use a distinct strict native-only binary"
}
$mainHashes = @(
    $installed.Values | ForEach-Object { $_.mainSha256 } |
        Select-Object -Unique
)
if ($mainHashes.Count -ne 1) {
    throw "The installed app source is not byte-identical across variants"
}

$nativeApp = Join-Path $installed["native-cpp"].root "resources\app"
$nativeFiles = @(
    Get-ChildItem $nativeApp -Recurse -File |
        ForEach-Object {
            [IO.Path]::GetRelativePath($nativeApp, $_.FullName)
        }
)
$forbiddenNativeFiles = @(
    $nativeFiles | Where-Object {
        $_ -match "dynwinrt|koffi|windows-ui-provider|generated"
    }
)
if ($forbiddenNativeFiles.Count) {
    throw "Native C++ app contains provider modules: $forbiddenNativeFiles"
}
$builtInApp = Join-Path $installed["built-in"].root "resources\app"
$forbiddenBuiltInFiles = @(
    Get-ChildItem $builtInApp -Recurse -File |
        ForEach-Object {
            [IO.Path]::GetRelativePath($builtInApp, $_.FullName)
        } |
        Where-Object {
            $_ -match "dynwinrt|koffi|windows-ui-provider|generated"
        }
)
if ($forbiddenBuiltInFiles.Count) {
    throw "BuiltIn app contains provider modules"
}

New-Item -ItemType Directory -Path $shortcutRoot -Force | Out-Null
$shell = New-Object -ComObject WScript.Shell
foreach ($spec in $variantSpecs) {
    $entry = $installed[$spec.Id]
    $shortcutPath = Join-Path $shortcutRoot `
        "$((Get-Content $entry.package -Raw | ConvertFrom-Json).productName).lnk"
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $entry.executable
    $shortcut.WorkingDirectory = $entry.root
    $shortcut.Description =
        "Three-way same-harness Electron application-menu comparison."
    $shortcut.IconLocation = "$($entry.icon),0"
    $shortcut.Save()
}

$sharedHashes = @{}
foreach ($file in Get-ChildItem (Join-Path $workspace "shared") -Recurse -File) {
    $relative = [IO.Path]::GetRelativePath(
        (Join-Path $workspace "shared"),
        $file.FullName
    ).Replace("\", "/")
    $sharedHashes[$relative] = (
        Get-FileHash $file.FullName -Algorithm SHA256
    ).Hash
}
$electronRepo = [IO.Path]::GetFullPath(
    (Join-Path $workspace "..\..")
)
$electronCommit = (
    git -C $electronRepo rev-parse HEAD 2>$null
).Trim()
if ($LASTEXITCODE -ne 0 -or $electronCommit.Length -ne 40) {
    throw "Unable to record Electron commit from: $electronRepo"
}
$manifest = [ordered]@{
    schemaVersion = 1
    installedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
    installRoot = [IO.Path]::GetFullPath($InstallRoot)
    electronRuntimeOutput = [IO.Path]::GetFullPath($ElectronRuntimeOutput)
    builtInOutput = [IO.Path]::GetFullPath($BuiltInOutput)
    nativeOutput = [IO.Path]::GetFullPath($NativeOutput)
    electronCommitAtInstall = $electronCommit
    architecture = [ordered]@{
        builtIn = "Electron Views application menu"
        jsLazy = "Corrected lazy dynwinrt provider; one WinUI renderer"
        nativeCpp = "Strict native C++/WinRT; Views application menu excluded"
    }
    installed = $installed
    source = [ordered]@{
        commonMain = Get-HashRecord `
            (Join-Path $comparisonSource "main-three-way.cjs") $workspace
        builtInPackage = Get-HashRecord `
            (Join-Path $comparisonSource "three-way-built-in-package.json") `
            $workspace
        jsLazyPackage = Get-HashRecord `
            (Join-Path $comparisonSource "three-way-winui-lazy-package.json") `
            $workspace
        nativePackage = Get-HashRecord `
            (Join-Path $comparisonSource "three-way-native-cpp-package.json") `
            $workspace
        provider = Get-HashRecord $providerSource $workspace
        dynwinrtNative = Get-HashRecord `
            (Join-Path $dynwinrtSource `
                "dist\dynwinrt.win32-x64-msvc.node") $null
        nativeBinaryProof = [ordered]@{
            note = "Run the native build with electron_application_menu_link_map=true and inspect the generated map; benchmark proof artifacts are intentionally not required by this source installer."
            nativeExecutableSha256 = (
                Get-FileHash (Join-Path $NativeOutput "electron.exe") `
                    -Algorithm SHA256
            ).Hash
        }
    }
    outputExecutables = [ordered]@{
        builtIn = Get-HashRecord `
            (Join-Path $BuiltInOutput "electron.exe") $null
        nativeCpp = Get-HashRecord `
            (Join-Path $NativeOutput "electron.exe") $null
    }
    sharedContentHashes = $sharedHashes
    runtimeFiles = $runtimeFiles
    locales = $localeNames
    nativeForbiddenProviderFiles = $forbiddenNativeFiles
    builtInForbiddenProviderFileCount = $forbiddenBuiltInFiles.Count
    stoppedBeforeInstall = $stoppedProcesses
    sharing = "Runtime files use NTFS hardlinks; locales use one shared junction target."
}
$manifest | ConvertTo-Json -Depth 10 |
    Set-Content -LiteralPath $manifestPath -Encoding UTF8

$launched = @()
if (-not $SkipLaunch) {
    foreach ($spec in $variantSpecs) {
        $entry = $installed[$spec.Id]
        $process = Start-Process -FilePath $entry.executable `
            -WorkingDirectory $entry.root -PassThru
        $launched += [ordered]@{
            variant = $spec.Id
            pid = $process.Id
            executable = $entry.executable
        }
    }
}

[ordered]@{
    status = "PASS"
    manifest = $manifestPath
    installed = $installed
    launched = $launched
} | ConvertTo-Json -Depth 8
