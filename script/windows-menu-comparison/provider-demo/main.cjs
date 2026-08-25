const fs = require('node:fs');
const path = require('node:path');

const { app, BaseWindow, Menu, WebContentsView } = require('electron');

const diagnosticsPath = process.env.ELECTRON_WINDOWS_UI_PROVIDER_DIAGNOSTICS;
let owner;
let view;
let rendererReplacement;
let menuInsetDip = 0;
let acceleratorInvocations = 0;

function writeDiagnostics(value) {
  if (!diagnosticsPath) return;
  fs.mkdirSync(path.dirname(diagnosticsPath), { recursive: true });
  fs.writeFileSync(diagnosticsPath, `${JSON.stringify(value, null, 2)}\n`);
}

async function waitUntil(predicate, message, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function layoutContent() {
  if (!owner || owner.isDestroyed() || !view) return;
  const bounds = owner.getContentBounds();
  const top = Math.max(0, Math.ceil(menuInsetDip));
  view.setBounds({
    x: 0,
    y: top,
    width: Math.max(0, bounds.width),
    height: Math.max(0, bounds.height - top)
  });
}

async function sendKey(keyCode, modifiers = []) {
  await view.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode,
    modifiers
  });
  await view.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode,
    modifiers
  });
}

async function run() {
  await app.whenReady();

  const provider = Menu.windowsUiProvider;
  if (!provider || provider.name !== '@microsoft/electron-winui-poc' || provider.renderer !== 'WinUI 3 MenuBar') {
    throw new Error('The configured dynwinrt Windows UI provider was not selected');
  }

  owner = new BaseWindow({
    show: false,
    width: 800,
    height: 600,
    title: 'dynwinrt Windows UI provider example'
  });
  view = new WebContentsView();
  owner.contentView.addChildView(view);
  owner.on('resize', layoutContent);
  owner.on('closed', () => {
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });

  await view.webContents.loadURL(
    'data:text/html,<meta charset="utf-8"><title>Provider example</title><input autofocus value="Renderer focus">'
  );

  rendererReplacement = provider.configureWindowRendererReplacement(owner, {
    webContents: view.webContents,
    onLayout(layout) {
      menuInsetDip = layout.insetDip;
      layoutContent();
    }
  });

  const menu = Menu.buildFromTemplate([
    {
      label: '&File',
      submenu: [
        {
          label: '&Status',
          accelerator: 'CommandOrControl+Shift+S',
          click() {
            acceleratorInvocations += 1;
          }
        },
        { type: 'separator' },
        { label: '&Close', click: () => owner.close() }
      ]
    },
    {
      label: '&Help',
      submenu: [{ label: '&About', click() {} }]
    }
  ]);

  owner.setMenu(menu);
  owner.show();
  view.webContents.focus();

  await waitUntil(() => {
    const state = provider.getWindowRendererReplacementState(owner);
    return (
      provider.activeHostCount === 1 &&
      provider.diagnostics.winuiMenuBarCount === 1 &&
      provider.diagnostics.keyboardAcceleratorCount >= 1 &&
      state?.active === true &&
      state.electronViewsRendererActive === false &&
      state.electronViewsRendererInstantiated === false &&
      state.nativeMenuAttachmentAttemptCount === 0 &&
      state.nativeMenuAttachmentCount === 0 &&
      state.menuInsetDip > 0 &&
      state.menuHeightSource !== 'platform-fallback'
    );
  }, 'Timed out waiting for the provider-only WinUI MenuBar');

  await sendKey('S', ['control', 'shift']);
  await waitUntil(() => acceleratorInvocations === 1, 'The provider accelerator did not dispatch exactly once');

  await view.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Alt' });
  await waitUntil(() => {
    const state = provider.getWindowStateForTesting(owner);
    return (state?.focusEntryCount ?? 0) >= 1 && state?.lastFocusEntrySucceeded;
  }, 'The Electron before-input-event hook did not transfer focus to WinUI');
  await view.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Alt' });
  await sendKey('Escape');

  const replacement = provider.getWindowRendererReplacementState(owner);
  const windowState = provider.getWindowStateForTesting(owner);
  writeDiagnostics({
    status: 'PASS',
    architecture: 'BaseWindow + WebContentsView + external dynwinrt WinUI provider',
    chromiumPretranslateRequired: false,
    inputIntegration: 'WinUI KeyboardAccelerator plus Electron before-input-event',
    provider: {
      name: provider.name,
      renderer: provider.renderer,
      activeHostCount: provider.activeHostCount,
      winuiMenuBarCount: provider.diagnostics.winuiMenuBarCount,
      keyboardAcceleratorCount: provider.diagnostics.keyboardAcceleratorCount,
      initializedLayers: [...provider.diagnostics.initializedLayers]
    },
    replacement: {
      mode: replacement.mode,
      active: replacement.active,
      electronViewsRendererActive: replacement.electronViewsRendererActive,
      electronViewsRendererInstantiated: replacement.electronViewsRendererInstantiated,
      nativeMenuAttachmentAttemptCount: replacement.nativeMenuAttachmentAttemptCount,
      nativeMenuAttachmentCount: replacement.nativeMenuAttachmentCount,
      preventedNativeMenuAttachmentCount: replacement.preventedNativeMenuAttachmentCount,
      menuInsetDip: replacement.menuInsetDip,
      menuHeightSource: replacement.menuHeightSource
    },
    acceleratorInvocations,
    altFocusEntryCount: windowState.focusEntryCount,
    loadedGeneratedModules: [...provider.diagnostics.loadedGeneratedModules]
  });

  owner.setMenu(null);
  rendererReplacement.dispose();
  owner.destroy();
  app.quit();
}

run().catch((error) => {
  writeDiagnostics({
    status: 'FAIL',
    error: error?.stack ?? String(error)
  });
  if (owner && !owner.isDestroyed()) owner.destroy();
  app.exit(1);
});
