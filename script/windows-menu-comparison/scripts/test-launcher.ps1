param(
    [string]$InstallRoot = (
        Join-Path $env:LOCALAPPDATA "DynWinRT Electron Comparison"
    )
)

$ErrorActionPreference = "Stop"
$launcher = Join-Path $InstallRoot `
    "Launcher\DynWinRT.ElectronComparison.Launcher.exe"
if (-not (Test-Path $launcher)) {
    throw "Launcher is not installed: $launcher"
}

& $launcher --validate-config --quiet
if ($LASTEXITCODE -ne 0) { throw "Config validation failed." }

$results = @()
foreach ($mode in "built-in","js-lazy","native-cpp") {
    $diagnostics = Join-Path $env:TEMP `
        "electron-menu-comparison-$mode-$([Guid]::NewGuid().ToString('N')).json"
    & $launcher --mode $mode --diagnostics $diagnostics --quiet
    if ($LASTEXITCODE -ne 0) { throw "$mode launch failed." }
    $value = Get-Content $diagnostics -Raw | ConvertFrom-Json
    if ($value.status -ne "PASS" -or $value.selectedMode -ne $mode) {
        throw "$mode diagnostics failed."
    }
    if (@($value.unselectedRootModules).Count -ne 0) {
        throw "$mode loaded an unselected implementation."
    }
    $results += [pscustomobject]@{
        mode = $mode
        pid = $value.state.pid
        executable = $value.selected.executable
        status = $value.status
    }
    Remove-Item $diagnostics -Force -ErrorAction SilentlyContinue
}

$results

