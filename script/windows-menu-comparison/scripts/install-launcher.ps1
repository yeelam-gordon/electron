param(
    [string]$InstallRoot = (
        Join-Path $env:LOCALAPPDATA "DynWinRT Electron Comparison"
    ),
    [switch]$CreateDirectShortcuts,
    [switch]$ResetConfig
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $root "unified-launcher\DynWinRT.UnifiedLauncher.csproj"
$schema = Join-Path $root "unified-launcher\launcher-config.schema.json"
$threeWayManifest = Join-Path $InstallRoot "three-way-install-manifest.json"
$publish = Join-Path $root "publish"
$launcherRoot = Join-Path $InstallRoot "Launcher"
$configRoot = Join-Path $InstallRoot "Config"
$configPath = Join-Path $configRoot "launcher-config.json"
$startMenu = Join-Path $env:APPDATA `
    "Microsoft\Windows\Start Menu\Programs\DynWinRT Electron Comparison"

function Get-FileHashRecord {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Base
    )
    $item = Get-Item -LiteralPath $Path
    return [ordered]@{
        relativePath = [IO.Path]::GetRelativePath(
            $Base, $item.FullName
        ).Replace("\", "/")
        bytes = [int64]$item.Length
        sha256 = (Get-FileHash $item.FullName -Algorithm SHA256).Hash
    }
}

function Get-RootInventory {
    param([Parameter(Mandatory)][string]$Root)
    $files = [Collections.Generic.List[string]]::new()
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push([IO.Path]::GetFullPath($Root))
    while ($pending.Count) {
        $directory = $pending.Pop()
        foreach ($file in [IO.Directory]::EnumerateFiles($directory)) {
            $files.Add([IO.Path]::GetFullPath($file))
        }
        foreach ($child in [IO.Directory]::EnumerateDirectories($directory)) {
            $attributes = [IO.File]::GetAttributes($child)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
                continue
            }
            $pending.Push([IO.Path]::GetFullPath($child))
        }
    }
    $records = @(
        $files |
            ForEach-Object {
                Get-FileHashRecord -Path $_ -Base $Root
            } |
            Sort-Object relativePath -CaseSensitive
    )
    $text = ($records | ForEach-Object {
        "$($_.relativePath)|$($_.bytes)|$($_.sha256)`n"
    }) -join ""
    $hash = [Security.Cryptography.SHA256]::HashData(
        [Text.Encoding]::UTF8.GetBytes($text)
    )
    return [ordered]@{
        fileCount = $records.Count
        totalBytes = [int64]((
            $records |
                ForEach-Object { [int64]$_.bytes } |
                Measure-Object -Sum
        ).Sum)
        aggregateSha256 = [Convert]::ToHexString($hash)
    }
}

foreach ($path in @($project, $schema, $threeWayManifest)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Required input is missing: $path"
    }
}

$installed = Get-Content $threeWayManifest -Raw | ConvertFrom-Json
$specs = [ordered]@{
    "built-in" = [ordered]@{
        displayName = "Original Electron Views"
        architecture = "Electron Views application menu"
        root = $installed.installed.'built-in'.root
        executable = $installed.installed.'built-in'.executable
        stateVariant = "built-in"
    }
    "js-lazy" = [ordered]@{
        displayName = "Lazy dynwinrt WinUI"
        architecture = "dynwinrt provider with one WinUI renderer"
        root = $installed.installed.'js-lazy'.root
        executable = $installed.installed.'js-lazy'.executable
        stateVariant = "winui-lazy"
    }
    "native-cpp" = [ordered]@{
        displayName = "Native C++ WinUI"
        architecture = "C++/WinRT; Views application menu excluded"
        root = $installed.installed.'native-cpp'.root
        executable = $installed.installed.'native-cpp'.executable
        stateVariant = "native-cpp-winui"
    }
}

foreach ($pair in $specs.GetEnumerator()) {
    if (-not (Test-Path -LiteralPath $pair.Value.executable -PathType Leaf)) {
        throw "Installed mode is missing: $($pair.Key)"
    }
}

if (Test-Path $publish) {
    Remove-Item -LiteralPath $publish -Recurse -Force
}
dotnet publish $project -c Release -r win-x64 --self-contained true `
    -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true `
    -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None `
    -p:DebugSymbols=false -o $publish --nologo
if ($LASTEXITCODE -ne 0) { throw "Launcher publish failed." }

$published = Join-Path $publish "DynWinRT.ElectronComparison.Launcher.exe"
if (Test-Path $launcherRoot) {
    Remove-Item -LiteralPath $launcherRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $launcherRoot,$configRoot,$startMenu -Force |
    Out-Null
Copy-Item $published (Join-Path $launcherRoot `
    "DynWinRT.ElectronComparison.Launcher.exe")
Copy-Item $schema (Join-Path $launcherRoot "launcher-config.schema.json")
$launcher = Join-Path $launcherRoot "DynWinRT.ElectronComparison.Launcher.exe"

$modes = [ordered]@{}
foreach ($pair in $specs.GetEnumerator()) {
    $inventoryPath = Join-Path $env:TEMP (
        "electron-menu-root-{0}-{1}.json" -f
            $pair.Key,
            [Guid]::NewGuid().ToString("N")
    )
    try {
        & $launcher --hash-root $pair.Value.root `
            --output $inventoryPath --quiet
        if ($LASTEXITCODE -ne 0) {
            throw "Root inventory failed: $($pair.Key)"
        }
        $inventory = Get-Content $inventoryPath -Raw | ConvertFrom-Json
    } finally {
        Remove-Item $inventoryPath -Force -ErrorAction SilentlyContinue
    }
    $appRoot = Join-Path $pair.Value.root "resources\app"
    $required = @(
        Get-FileHashRecord -Path $pair.Value.executable `
            -Base $InstallRoot
        Get-FileHashRecord -Path (Join-Path $appRoot "main.cjs") `
            -Base $InstallRoot
        Get-FileHashRecord -Path (Join-Path $appRoot "package.json") `
            -Base $InstallRoot
    )
    if ($pair.Key -eq "js-lazy") {
        $required += Get-FileHashRecord -Path (
            Join-Path $appRoot "windows-ui-provider.cjs"
        ) -Base $InstallRoot
    }
    $modes[$pair.Key] = [ordered]@{
        displayName = $pair.Value.displayName
        architecture = $pair.Value.architecture
        rootRelativePath = [IO.Path]::GetRelativePath(
            $InstallRoot, $pair.Value.root
        ).Replace("\", "/")
        executableRelativePath = [IO.Path]::GetRelativePath(
            $InstallRoot, $pair.Value.executable
        ).Replace("\", "/")
        variantDirectory = Split-Path $pair.Value.root -Leaf
        expectedStateVariant = $pair.Value.stateVariant
        rootInventorySha256 = $inventory.aggregateSha256
        rootFileCount = $inventory.fileCount
        rootTotalBytes = $inventory.totalBytes
        requiredFiles = $required
    }
}

$manifestPath = Join-Path $launcherRoot "product-manifest.json"
[ordered]@{
    schemaVersion = 1
    productName = "DynWinRT Electron Comparison"
    defaultMode = "built-in"
    configRelativePath = "Config/launcher-config.json"
    userDataRelativePath = "UnifiedUserData"
    diagnosticsRelativePath = "Diagnostics"
    modes = $modes
} | ConvertTo-Json -Depth 12 | Set-Content $manifestPath -Encoding utf8

if ($ResetConfig -and (Test-Path $configPath)) {
    Remove-Item $configPath -Force
}
if (-not (Test-Path $configPath)) {
    & $launcher --set-default built-in --quiet
    if ($LASTEXITCODE -ne 0) { throw "Default config creation failed." }
}
& $launcher --validate-config --quiet
if ($LASTEXITCODE -ne 0) { throw "Launcher config validation failed." }

$shell = New-Object -ComObject WScript.Shell
try {
    $shortcut = $shell.CreateShortcut(
        (Join-Path $startMenu "DynWinRT Electron Comparison.lnk")
    )
    $shortcut.TargetPath = $launcher
    $shortcut.Arguments = "--ui --quiet"
    $shortcut.WorkingDirectory = $launcherRoot
    $shortcut.Description = "Choose one isolated menu implementation"
    $shortcut.IconLocation = "$launcher,0"
    $shortcut.Save()

    if ($CreateDirectShortcuts) {
        foreach ($pair in $specs.GetEnumerator()) {
            $direct = $shell.CreateShortcut(
                (Join-Path $startMenu "$($pair.Value.displayName).lnk")
            )
            $direct.TargetPath = $launcher
            $direct.Arguments = "--mode $($pair.Key) --quiet"
            $direct.WorkingDirectory = $launcherRoot
            $direct.Description = "Launch $($pair.Value.displayName)"
            $direct.IconLocation = "$($pair.Value.executable),0"
            $direct.Save()
        }
    }
} finally {
    [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) |
        Out-Null
}

[pscustomobject]@{
    launcher = $launcher
    config = $configPath
    startMenu = $startMenu
    modes = @($specs.Keys)
}
