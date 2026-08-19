# Windows application-menu comparison

This experimental package builds and launches three isolated Electron menu
implementations:

1. **Original Electron Views**
2. **Lazy dynwinrt WinUI**
3. **Native C++/WinRT WinUI**

The launcher selects a separate executable root **before process startup**.
It never loads multiple implementations and hides the unselected renderers.

## Prerequisites

- A synced Electron checkout with build dependencies.
- PowerShell 7, Node.js 24+, .NET SDK 10.
- A local dynwinrt checkout built with:

  ```powershell
  cargo build -p dynwinrt-codegen --release
  npm --prefix C:\s\dynwinrt\bindings\js run build
  ```

- Windows SDK metadata, normally:
  `C:\Program Files (x86)\Windows Kits\10\UnionMetadata\10.0.26100.0\Windows.winmd`.
- A Windows App SDK development directory containing
  `bin\x64\Microsoft.WindowsAppRuntime.Bootstrap.dll`. Pass it to the build
  script with `-WindowsAppSdkDir`.

## Build

From `script\windows-menu-comparison`:

```powershell
npm install

pwsh -NoProfile -File .\scripts\generate-winui.ps1 `
  -DynwinrtRepo C:\s\dynwinrt `
  -MetadataDir C:\path\to\flat-windows-app-sdk-winmd-folder

pwsh -NoProfile -File .\scripts\build-menu-variants.ps1 `
  -WindowsAppSdkDir C:\path\to\windows-app-sdk-dev-root
```

The build creates separate BuiltIn and NativeCppWinUI output directories. The
native GN configuration compiles Electron's Windows Views application-menu
renderer out of the binary.

`MetadataDir` must contain the Windows App SDK `.winmd` files from the
Foundation, InteractiveExperiences, WinUI and WebView2 NuGet packages. SDK
metadata is intentionally not vendored in this branch.

## Install all three immutable roots

```powershell
pwsh -NoProfile -File .\scripts\install-three-way-menu-comparison.ps1 `
  -ElectronRuntimeOutput C:\eb\src\out\Testing `
  -BuiltInOutput C:\eb\src\out\MenuVariants\BuiltIn `
  -NativeOutput C:\eb\src\out\MenuVariants\NativeCppWinUI `
  -DynwinrtRepo C:\s\dynwinrt `
  -SkipLaunch
```

## Install the configurable launcher

```powershell
pwsh -NoProfile -File .\scripts\install-launcher.ps1 `
  -CreateDirectShortcuts
```

Start Menu contains **DynWinRT Electron Comparison**. Configuration is stored
at:

```text
%LOCALAPPDATA%\DynWinRT Electron Comparison\Config\launcher-config.json
```

Example:

```json
{
  "schemaVersion": 1,
  "mode": "native-cpp"
}
```

Changing mode requires an application restart. This is intentional: switching
inside one Electron process would violate renderer/module isolation.

## Test isolation

```powershell
pwsh -NoProfile -File .\scripts\test-launcher.ps1
```

The test launches each mode and rejects any process tree that loads modules
from an unselected implementation root.

## Scope

The menu subset supports top-level submenu headers, normal items, separators,
enabled/visible state, access keys, accelerators and callbacks. Unsupported
nested, checkbox/radio and icon shapes fail closed in the WinUI variants.

This directory intentionally excludes generated projections, node_modules,
Electron binaries, Windows App SDK binaries and benchmark artifacts.
