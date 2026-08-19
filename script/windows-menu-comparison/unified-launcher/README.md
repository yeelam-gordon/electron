# Unified three-mode launcher

This native .NET Windows launcher selects one of three separately installed,
hash-pinned executable roots **before** creating the application process:

- `built-in` — Electron Views application menu
- `js-lazy` — corrected lazy dynwinrt single WinUI renderer
- `native-cpp` — strict native C++/WinRT WinUI with the Views renderer excluded

It never combines the implementations in one Electron binary.

## CLI

```powershell
$launcher = "$env:LOCALAPPDATA\DynWinRT Electron Comparison\Launcher\DynWinRT.ElectronComparison.Launcher.exe"

& $launcher                         # launch the saved default
& $launcher --ui                    # accessible graphical selector
& $launcher --mode js-lazy          # one-time mode override
& $launcher --mode native-cpp --save
& $launcher --set-default built-in  # save only
& $launcher --show-config
& $launcher --validate-config
```

The default config is
`%LOCALAPPDATA%\DynWinRT Electron Comparison\Config\launcher-config.json`.
Writes use a flushed same-directory temporary file plus atomic replacement.
The JSON schema is installed beside the launcher and rejects unknown
properties, unsupported schema versions, and unknown modes.

Every launch verifies the selected root inventory and required file hashes,
switches away from any previously selected product mode, waits for ready state,
enumerates the selected process tree and loaded modules, and writes diagnostics
under `%LOCALAPPDATA%\DynWinRT Electron Comparison\Diagnostics`.

Install and test:

```powershell
.\scripts\install-launcher.ps1 -CreateDirectShortcuts
.\scripts\test-launcher.ps1
```

For simultaneous visual acceptance, the post-benchmark identity host is
title-only: it persistently enforces `1 — Original Electron Views`,
`2 — Lazy dynwinrt WinUI`, and `3 — Native C++ WinUI` without creating any
visible banner or overlay. Run
`.\scripts\install-and-launch-labeled-three.ps1` to install that host, arrange
all three immutable apps, and capture title-only evidence.
