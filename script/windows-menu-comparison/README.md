# dynwinrt Windows UI provider example

This provider-only example exercises Electron's external Windows UI provider
contract with a real dynwinrt-created WinUI 3 `MenuBar`. It does not contain or
build the native C++/WinRT renderer, and it does not use the Chromium message
pretranslation patch.

The app uses `BaseWindow` plus `WebContentsView`, configures the provider's
explicit renderer-replacement contract before installing the menu, and keeps
Electron `Menu` / `MenuItem` as the command model. The smoke test requires:

- exactly one live WinUI `MenuBar`;
- zero Electron Views/native-menu attachment attempts;
- a measured provider-owned top inset;
- successful Alt focus entry through Electron's `before-input-event` hook;
- one `Ctrl+Shift+S` accelerator invocation;
- no Chromium pretranslation patch in the Electron or Chromium source trees.

## Prerequisites

- A built dynwinrt checkout.
- Node.js 24+ and PowerShell 7.
- A Windows App SDK development directory containing
  `bin\x64\Microsoft.WindowsAppRuntime.Bootstrap.dll`.
- A flat metadata directory containing the Windows App SDK `.winmd` files.

Generated projections, SDK metadata, native binaries, `node_modules`, and test
artifacts are intentionally ignored and are not committed.

## Generate and test

From `script\windows-menu-comparison`:

```powershell
npm ci

pwsh -NoProfile -File .\scripts\generate-winui.ps1 `
  -DynwinrtRepo C:\s\dynwinrt `
  -MetadataDir C:\path\to\flat-windows-app-sdk-winmd-folder

pwsh -NoProfile -File .\scripts\test-provider-example.ps1 `
  -ElectronOutput C:\eb\src\out\MenuVariantsV3\BuiltIn `
  -DynwinrtRepo C:\s\dynwinrt `
  -WindowsAppSdkDir C:\path\to\windows-app-sdk-dev-root
```

The Electron output must be rebuilt from this branch after the Chromium
pretranslation changes have been removed from the Chromium working tree. The
test rejects a source tree that still contains those changes.
