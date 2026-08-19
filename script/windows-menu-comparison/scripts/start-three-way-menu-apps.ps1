param(
    [string]$OutputPath = (
        Join-Path (Split-Path -Parent $PSScriptRoot) `
            "artifacts\three-way-menu-benchmark-v1\current-running.json"
    )
)

$ErrorActionPreference = "Stop"
$installRoot = Join-Path $env:LOCALAPPDATA `
    "DynWinRT Electron Comparison"
$userDataRoot = Join-Path $installRoot "UserData"
$specs = @(
    [ordered]@{
        variant = "built-in"
        directory = "BuiltIn"
        executable = "DynWinRTElectronBuiltIn.exe"
    },
    [ordered]@{
        variant = "js-lazy"
        directory = "WinUILazy"
        executable = "DynWinRTElectronWinUILazy.exe"
    },
    [ordered]@{
        variant = "native-cpp"
        directory = "NativeCppWinUI"
        executable = "DynWinRTElectronNativeCppWinUI.exe"
    }
)
$paths = @(
    $specs | ForEach-Object {
        Join-Path $installRoot "$($_.directory)\$($_.executable)"
    }
)
foreach ($process in Get-CimInstance Win32_Process) {
    if ($process.ExecutablePath -in $paths) {
        Stop-Process -Id $process.ProcessId -Force `
            -ErrorAction SilentlyContinue
    }
}
Start-Sleep -Milliseconds 750

$previousTheme = $env:ELECTRON_WINUI_COMPARISON_THEME
$env:ELECTRON_WINUI_COMPARISON_THEME = "light"
$launched = @()
try {
    foreach ($spec in $specs) {
        $statePath = Join-Path $userDataRoot `
            "$($spec.directory)\comparison-state.json"
        if (Test-Path -LiteralPath $statePath) {
            Remove-Item -LiteralPath $statePath -Force
        }
        $executable = Join-Path $installRoot `
            "$($spec.directory)\$($spec.executable)"
        $process = Start-Process -FilePath $executable `
            -WorkingDirectory (Split-Path $executable) -PassThru
        $deadline = (Get-Date).AddSeconds(45)
        $state = $null
        do {
            Start-Sleep -Milliseconds 100
            if (Test-Path -LiteralPath $statePath) {
                try {
                    $state = Get-Content $statePath -Raw | ConvertFrom-Json
                } catch {
                    continue
                }
                if ($state.phase -eq "failed") {
                    throw "$($spec.variant) failed: $($state.lastAction)"
                }
                if ($state.phase -eq "ready") { break }
            }
        } while ((Get-Date) -lt $deadline)
        if (-not $state -or $state.phase -ne "ready") {
            throw "$($spec.variant) did not become ready"
        }
        $launched += [ordered]@{
            variant = $spec.variant
            pid = [int]$state.pid
            launcherPid = [int]$process.Id
            executable = $executable
            sha256 = (Get-FileHash $executable -Algorithm SHA256).Hash
            statePath = $statePath
            windowArchitecture = $state.windowArchitecture
        }
    }
} finally {
    if ($null -eq $previousTheme) {
        Remove-Item Env:ELECTRON_WINUI_COMPARISON_THEME `
            -ErrorAction SilentlyContinue
    } else {
        $env:ELECTRON_WINUI_COMPARISON_THEME = $previousTheme
    }
}

$result = [ordered]@{
    schemaVersion = 1
    status = "PASS"
    launchedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
    variants = $launched
}
New-Item -ItemType Directory -Path (Split-Path -Parent $OutputPath) `
    -Force | Out-Null
$result | ConvertTo-Json -Depth 6 |
    Set-Content -LiteralPath $OutputPath -Encoding UTF8
$result | ConvertTo-Json -Depth 6
