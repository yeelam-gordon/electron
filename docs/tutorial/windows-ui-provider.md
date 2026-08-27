# Windows UI provider

> [!WARNING]
> This experimental API is available only on Windows.

An application can select an npm package that supplies API-compatible
implementations for selected main-process Windows UI exports.

```json
{
  "dependencies": {
    "@microsoft/electron-winui": "^0.1.0"
  },
  "electron": {
    "windowsUi": {
      "provider": "@microsoft/electron-winui",
      "apiVersion": 1,
      "fallback": "error",
      "surfaces": ["Menu", "dialog"]
    }
  }
}
```

Electron resolves the provider relative to the application's `package.json`
before loading the application's main entry point. Electron does not scan
dependencies or global modules for providers.

The provider module exports:

```js
module.exports = {
  apiVersion: 1,
  supportedElectronMajors: [45, 46],
  exports: {
    Menu,
    dialog,
    Notification,
    Tray
  },
  dispose () {
    // Release native resources before Electron exits.
  }
}
```

The provider package should also declare a matching Electron peer dependency.
Provider releases are versioned independently from Electron; a single provider
release may support multiple Electron majors while provider API version 1
remains compatible.

A provider that needs to preserve or wrap Electron's built-in implementation can
instead supply a lazy resolver:

```js
module.exports = {
  apiVersion: 1,
  getExport (name, loadBuiltin) {
    const builtin = loadBuiltin()
    if (name !== 'dialog') return builtin
    return {
      ...builtin,
      async showMessageBox (...args) {
        // Provider-specific behavior before or after Electron's implementation.
        return builtin.showMessageBox(...args)
      }
    }
  }
}
```

`loadBuiltin` must be called only when the provider needs the Electron
implementation. This avoids loading unused built-ins and prevents providers from
reaching into `process._linkedBinding`.

Each replacement must preserve the corresponding Electron public API. Missing
surfaces use the built-in implementation when `fallback` is `builtin`, or throw
when `fallback` is `error`.

Native provider binaries must be unpacked from ASAR. Provider code runs with
the same main-process privileges as application code and is not a security
boundary.
