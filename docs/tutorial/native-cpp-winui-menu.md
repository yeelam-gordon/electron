# Native C++/WinRT WinUI application menu

> [!WARNING]
> This experimental build mode is available only on Windows.

Electron can project its existing `Menu` / `MenuItem` command model into one
WinUI 3 `MenuBar` hosted by a XAML island. The application API remains
unchanged:

```js
const { app, BrowserWindow, Menu } = require('electron')

app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 800, height: 600 })
  window.setMenu(Menu.buildFromTemplate([
    {
      label: '&File',
      submenu: [
        { label: '&Status', accelerator: 'Ctrl+Shift+S', click () {} },
        { type: 'separator' },
        { role: 'quit' }
      ]
    }
  ]))
})
```

The renderer is selected when Electron is built. It is not a runtime provider
and it does not load dynwinrt, Koffi, generated projections, or an external
provider module.

## Build

Set these GN arguments in a dedicated output directory:

```gn
import("//electron/build/args/testing.gn")

enable_native_cpp_winui_menu = true
electron_winappsdk_dir = "C:\\path\\to\\windows-app-sdk-development-root"
electron_application_menu_link_map = true
```

`electron_winappsdk_dir` must contain the C++/WinRT headers under
`include\winrt` and
`bin\x64\Microsoft.WindowsAppRuntime.Bootstrap.dll` for an x64 build.

Build incrementally:

```powershell
gn gen out\NativeCppWinUI
autoninja -C out\NativeCppWinUI `
  electron electron_windows_application_menu_model_unittests
```

The build flag is exclusive on Windows:

- `ENABLE_NATIVE_CPP_WINUI_MENU` is enabled.
- `ENABLE_ELECTRON_VIEWS_APPLICATION_MENU` is disabled.
- Electron's Views `menu_bar.cc`, `menu_delegate.cc`, and
  `submenu_button.cc` are removed from the target.
- Unsupported menu shapes fail closed instead of falling back to the Views
  application-menu renderer.

`electron_api_menu_views.cc` remains because it owns the shared JavaScript
`Menu` model and popup-menu API on Views-based windows. The removed files are
the window-attached Electron Views application-menu renderer.

## Tests

Run the 15 menu-model unit tests:

```powershell
out\NativeCppWinUI\electron_windows_application_menu_model_unittests.exe
```

Run the native integration specs:

```powershell
$env:ELECTRON_OUT_DIR = "NativeCppWinUI"
$env:ELECTRON_NATIVE_CPP_WINUI_MENU_TEST = "1"
node .\script\spec-runner.js '-g=native C++ WinUI application menu'
```

The integration specs verify one WinUI `MenuBar`, zero Views menu-bar
constructions or attachments, layout/inset behavior, access keys,
accelerators, focus restoration, theme propagation, DPI changes, lifecycle,
and fail-closed unsupported shapes.

## Link proof

With `electron_application_menu_link_map = true`, verify the native renderer is
present and the three Electron Views application-menu renderer objects are
absent:

```powershell
$map = "out\NativeCppWinUI\electron.map"

Select-String $map -Pattern `
  'windows_application_menu_renderer_(native|winui)\.obj'

if (Select-String $map -Pattern `
  '\s(menu_bar|menu_delegate|submenu_button)\.obj\s*$') {
  throw "Electron Views application-menu renderer was linked"
}
```

The generated Ninja graph provides a source-level companion check:

```powershell
$ninjaFiles = Get-ChildItem out\NativeCppWinUI -Filter *.ninja
if (Select-String $ninjaFiles `
  'shell/browser/ui/views/(menu_bar|menu_delegate|submenu_button)\.cc') {
  throw "Electron Views application-menu source was compiled"
}
```

## Chromium message pretranslation

The native renderer calls `ContentPreTranslateMessage` for its XAML island.
Electron therefore registers the native renderer with a Chromium UI message
pump callback that runs before `TranslateMessage` and `DispatchMessage`.

This patch belongs to the native C++ implementation:

```text
patches/chromium/feat_add_pretranslate_callback_to_windows_message_pump.patch
```

The external dynwinrt provider does not use this callback. It installs WinUI
`KeyboardAccelerator` objects and handles renderer focus/navigation through
Electron's `before-input-event` hook.

## Current limits

- Framed Windows windows only.
- Top-level submenu headers, normal items, separators, enabled/visible state,
  access keys, accelerators, and callbacks.
- Nested submenus, checkbox/radio items, icons, and top-level commands fail
  closed.
