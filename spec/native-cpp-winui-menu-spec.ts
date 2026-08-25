import { BrowserWindow, Menu } from 'electron/main';

import { expect } from 'chai';

import { setTimeout } from 'node:timers/promises';

import { ifdescribe } from './lib/spec-helpers';
import { closeAllWindows } from './lib/window-helpers';

const enabled = process.platform === 'win32' && process.env.ELECTRON_NATIVE_CPP_WINUI_MENU_TEST === '1';

async function waitUntil(condition: () => boolean, message: string) {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) {
    await setTimeout(25);
  }
  expect(condition(), message).to.equal(true);
}

async function sendKeyChord(
  window: BrowserWindow,
  keyCode: string,
  modifiers: Array<'alt' | 'control' | 'shift'> = []
) {
  window.webContents.focus();
  window.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode,
    modifiers
  });
  window.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode,
    modifiers
  });
  await setTimeout(50);
}

async function sendAccessKey(window: BrowserWindow, keyCode: string) {
  window.webContents.focus();
  window.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode: 'Alt'
  });
  window.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode,
    modifiers: ['alt']
  });
  window.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode,
    modifiers: ['alt']
  });
  window.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode: 'Alt'
  });
  await setTimeout(50);
}

function createHeaderCountMenu(count: number) {
  return Menu.buildFromTemplate(
    Array.from({ length: count }, (_, index) => ({
      label: `&${index + 1} Header ${index + 1}`,
      submenu: [{ label: `Command ${index + 1}`, click: () => {} }]
    }))
  );
}

async function waitForDiagnostics(window: BrowserWindow) {
  const getDiagnostics = () => (window as any)._getNativeCppWinUiMenuDiagnostics();
  const deadline = Date.now() + 10_000;
  let diagnostics = getDiagnostics();
  while (
    Date.now() < deadline &&
    (diagnostics.menuHeightDip <= 0 ||
      diagnostics.xamlRasterizationScale <= 0 ||
      diagnostics.menuIsLoaded !== true ||
      !['actual-height', 'desired-size'].includes(diagnostics.menuHeightSource))
  ) {
    await setTimeout(25);
    diagnostics = getDiagnostics();
  }
  return diagnostics;
}

function createSupportedMenu(onStatus: () => void = () => {}) {
  return Menu.buildFromTemplate([
    {
      label: '&File',
      submenu: [
        {
          label: '&Status',
          accelerator: 'CommandOrControl+Shift+S',
          click: onStatus
        },
        { type: 'separator' },
        { label: '&Quit', click: () => {} }
      ]
    },
    {
      label: '&Shell',
      submenu: [
        { label: '&Disabled', enabled: false, click: () => {} },
        { label: '&Hidden', visible: false, click: () => {} }
      ]
    }
  ]);
}

ifdescribe(enabled)('native C++ WinUI application menu', () => {
  afterEach(closeAllWindows);

  it('uses one WinUI MenuBar and no Chromium Views menu renderer', async () => {
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({
      show: true,
      width: 800,
      height: 600
    });
    const menu = createSupportedMenu();

    window.setMenu(menu);
    const diagnostics = await waitForDiagnostics(window);

    expect(diagnostics.renderer).to.equal('native-cpp-winui');
    expect(diagnostics.buildIdentity).to.equal('native-cpp-winui-only');
    expect(diagnostics.viewsApplicationMenuCompiled).to.equal(false);
    expect(diagnostics.nativeRendererRequested).to.equal(true);
    expect(diagnostics.nativeRendererCompiled).to.equal(true);
    expect(diagnostics.nativeRendererActive).to.equal(true);
    expect(diagnostics.runtimeInitialized).to.equal(true);
    expect(diagnostics.xamlInitialized).to.equal(true);
    expect(diagnostics.dispatcherQueueAvailable).to.equal(true);
    expect(diagnostics.xamlMetadataProviderInstalled).to.equal(true);
    expect(diagnostics.xamlManagerInitialized).to.equal(true);
    expect(diagnostics.xamlControlsResourcesInstalled).to.equal(true);
    expect(diagnostics.applicationResourceDictionaryCount).to.be.greaterThan(0);
    expect(diagnostics.xamlRootAvailable).to.equal(true);
    expect(diagnostics.menuIsLoaded).to.equal(true);
    expect(diagnostics.containerWindowVisible).to.equal(true);
    expect(diagnostics.xamlHostWindowVisible).to.equal(true);
    expect(diagnostics.apartmentType).to.be.oneOf(['STA', 'MAINSTA']);
    expect(diagnostics.runtimeThreadId).to.equal(diagnostics.windowThreadId);
    expect(diagnostics.winuiMenuBarCount).to.equal(1);
    expect(diagnostics.topLevelHeaderCount).to.equal(2);
    expect(diagnostics.visibleTopLevelHeaderCount).to.equal(2);
    expect(diagnostics.viewsMenuBarConstructionCount).to.equal(0);
    expect(diagnostics.viewsMenuBarAttachmentCount).to.equal(0);
    expect(diagnostics.viewsNativeMenuAttachmentCount).to.equal(0);
    expect(diagnostics.viewsSubmenuButtonCount).to.equal(0);
    expect(diagnostics.viewsMenuBarAttached).to.equal(false);
    expect(diagnostics.menuHeightDip).to.be.greaterThan(0);
    expect(diagnostics.menuHeightPixels).to.be.greaterThan(0);
    expect(diagnostics.rootContentInsetDip).to.equal(diagnostics.menuHeightDip);
    expect(diagnostics.contentBoundsDip.y).to.equal(diagnostics.menuHeightDip);
    expect(diagnostics.hostBoundsPixels.height).to.equal(diagnostics.menuHeightPixels);
    expect(Math.max(diagnostics.menuActualHeightDip, diagnostics.menuDesiredHeightDip)).to.be.greaterThan(0);
    expect(diagnostics.menuHeightSource).to.be.oneOf(['actual-height', 'desired-size']);
    expect(diagnostics.lastError).to.equal('');
  });

  it('dispatches accelerators exactly once', async () => {
    Menu.setApplicationMenu(null);
    let invocationCount = 0;
    const window = new BrowserWindow({
      show: true,
      width: 800,
      height: 600
    });
    await window.loadURL('data:text/html,<input autofocus>');
    window.setMenu(
      createSupportedMenu(() => {
        invocationCount++;
      })
    );
    await waitForDiagnostics(window);
    window.webContents.focus();

    await sendKeyChord(window, 'S', ['control', 'shift']);

    await waitUntil(() => invocationCount === 1, 'accelerator dispatches once');
    expect(invocationCount).to.equal(1);
  });

  it('updates visibility and content inset without constructing Views', async () => {
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({
      show: false,
      width: 800,
      height: 600
    });
    window.setMenu(createSupportedMenu());
    const visible = await waitForDiagnostics(window);

    window.setMenuBarVisibility(false);
    await setTimeout(50);
    const hidden = (window as any)._getNativeCppWinUiMenuDiagnostics();
    expect(hidden.menuVisible).to.equal(false);
    expect(hidden.rootContentInsetDip).to.equal(0);
    expect(hidden.hostBoundsPixels.height).to.equal(0);
    expect(hidden.viewsMenuBarConstructionCount).to.equal(0);

    window.setMenuBarVisibility(true);
    await setTimeout(50);
    const restored = (window as any)._getNativeCppWinUiMenuDiagnostics();
    expect(restored.menuVisible).to.equal(true);
    expect(restored.rootContentInsetDip).to.equal(visible.menuHeightDip);
    expect(restored.hostBoundsPixels.height).to.equal(restored.menuHeightPixels);
    expect(restored.viewsMenuBarConstructionCount).to.equal(0);
  });

  it('supports removal and reinstallation without Views fallback', async () => {
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({ show: false });
    window.setMenu(createSupportedMenu());
    await waitForDiagnostics(window);

    window.setMenu(null);
    const removed = (window as any)._getNativeCppWinUiMenuDiagnostics();
    expect(removed.winuiMenuBarCount).to.equal(0);
    expect(removed.rootContentInsetDip).to.equal(0);
    expect(removed.viewsMenuBarConstructionCount).to.equal(0);
    expect(removed.viewsMenuBarAttachmentCount).to.equal(0);

    window.setMenu(createSupportedMenu());
    const reinstalled = await waitForDiagnostics(window);
    expect(reinstalled.winuiMenuBarCount).to.equal(1);
    expect(reinstalled.viewsMenuBarConstructionCount).to.equal(0);
    expect(reinstalled.lastError).to.equal('');
  });

  it('shares one STA runtime safely across multiple windows', async () => {
    Menu.setApplicationMenu(null);
    const first = new BrowserWindow({ show: false });
    const second = new BrowserWindow({ show: false });
    first.setMenu(createSupportedMenu());
    second.setMenu(createSupportedMenu());
    const [firstDiagnostics, secondDiagnostics] = await Promise.all([
      waitForDiagnostics(first),
      waitForDiagnostics(second)
    ]);

    expect(firstDiagnostics.runtimeInitializationCount).to.equal(1);
    expect(secondDiagnostics.runtimeInitializationCount).to.equal(1);
    expect(secondDiagnostics.xamlApplicationCount).to.equal(1);
    expect(secondDiagnostics.activeHostCount).to.equal(2);
    expect(firstDiagnostics.runtimeThreadId).to.equal(secondDiagnostics.runtimeThreadId);

    first.destroy();
    await setTimeout(100);
    const remaining = (second as any)._getNativeCppWinUiMenuDiagnostics();
    expect(remaining.activeHostCount).to.equal(1);
    expect(remaining.nativeRendererActive).to.equal(true);
    expect(remaining.lastError).to.equal('');
  });

  it('fails closed for unsupported nested menu shapes', () => {
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({ show: false });
    const unsupported = Menu.buildFromTemplate([
      {
        label: '&File',
        submenu: [
          {
            label: '&Nested',
            submenu: [{ label: '&Child', click: () => {} }]
          }
        ]
      }
    ]);

    expect(() => window.setMenu(unsupported)).to.throw(/support only normal items and separators/);

    const diagnostics = (window as any)._getNativeCppWinUiMenuDiagnostics();
    expect(diagnostics.viewsMenuBarConstructionCount).to.equal(0);
    expect(diagnostics.viewsMenuBarAttachmentCount).to.equal(0);
    expect(diagnostics.viewsNativeMenuAttachmentCount).to.equal(0);
    expect(diagnostics.winuiMenuBarCount).to.equal(0);
  });

  it('fails closed for check and radio menu items', () => {
    Menu.setApplicationMenu(null);
    for (const type of ['checkbox', 'radio'] as const) {
      const window = new BrowserWindow({ show: false });
      const unsupported = Menu.buildFromTemplate([
        {
          label: '&File',
          submenu: [{ label: '&Unsupported', type }]
        }
      ]);

      expect(() => window.setMenu(unsupported)).to.throw(/support only normal items and separators/);
      const diagnostics = (window as any)._getNativeCppWinUiMenuDiagnostics();
      expect(diagnostics.viewsMenuBarConstructionCount).to.equal(0);
      expect(diagnostics.winuiMenuBarCount).to.equal(0);
      window.destroy();
    }
  });

  it('invokes enabled hidden accelerators only when allowed', async () => {
    Menu.setApplicationMenu(null);
    let allowed = 0;
    let blocked = 0;
    const window = new BrowserWindow({ show: true });
    await window.loadURL('data:text/html,<input autofocus>');
    const menu = Menu.buildFromTemplate([
      {
        label: '&File',
        submenu: [
          {
            label: 'Allowed hidden',
            visible: false,
            accelerator: 'CommandOrControl+Shift+H',
            acceleratorWorksWhenHidden: true,
            click: () => {
              allowed++;
            }
          },
          {
            label: 'Blocked hidden',
            visible: false,
            accelerator: 'CommandOrControl+Shift+B',
            acceleratorWorksWhenHidden: false,
            click: () => {
              blocked++;
            }
          }
        ]
      }
    ]);
    window.setMenu(menu);
    await waitForDiagnostics(window);

    await sendKeyChord(window, 'H', ['control', 'shift']);
    await sendKeyChord(window, 'B', ['control', 'shift']);
    expect(allowed).to.equal(1);
    expect(blocked).to.equal(0);
  });

  it('opens a digit access key', async () => {
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({ show: true });
    await window.loadURL('data:text/html,<input autofocus>');
    const menu = Menu.buildFromTemplate([
      {
        label: '&1 Tools',
        submenu: [{ label: 'Command', click: () => {} }]
      }
    ]);
    const submenu = menu.items[0].submenu!;
    let willShow = 0;
    submenu.on('menu-will-show', () => {
      willShow++;
    });
    window.setMenu(menu);
    await waitForDiagnostics(window);

    await sendAccessKey(window, '1');
    await waitUntil(() => willShow === 1, 'digit access key opens menu');
  });

  for (const action of ['remove', 'replace', 'destroy'] as const) {
    it(`${action}s safely during menu-will-show`, async () => {
      Menu.setApplicationMenu(null);
      const window = new BrowserWindow({ show: true });
      await window.loadURL('data:text/html,<input autofocus>');
      const original = createHeaderCountMenu(1);
      const replacement = createHeaderCountMenu(3);
      const submenu = original.items[0].submenu!;
      submenu.once('menu-will-show', () => {
        if (action === 'remove') {
          window.setMenu(null);
        } else if (action === 'replace') {
          window.setMenu(replacement);
        } else {
          window.destroy();
        }
      });
      window.setMenu(original);
      await waitForDiagnostics(window);

      await sendAccessKey(window, '1');
      if (action === 'destroy') {
        await waitUntil(() => window.isDestroyed(), 'window destroyed');
      } else {
        await waitUntil(() => {
          const diagnostics = (window as any)._getNativeCppWinUiMenuDiagnostics();
          return diagnostics.topLevelHeaderCount === (action === 'replace' ? 3 : 0);
        }, `${action} wins menu-will-show reentrancy`);
      }
    });
  }

  for (const action of ['remove', 'replace', 'destroy'] as const) {
    it(`${action}s safely during menu-will-close`, async () => {
      Menu.setApplicationMenu(null);
      const window = new BrowserWindow({ show: true });
      await window.loadURL('data:text/html,<input autofocus>');
      const original = createHeaderCountMenu(1);
      const outerReplacement = createHeaderCountMenu(2);
      const listenerReplacement = createHeaderCountMenu(3);
      const submenu = original.items[0].submenu!;
      let opened = false;
      submenu.once('menu-will-show', () => {
        opened = true;
      });
      window.setMenu(original);
      await waitForDiagnostics(window);
      await sendAccessKey(window, '1');
      await waitUntil(() => opened, 'submenu opened before close test');

      submenu.once('menu-will-close', () => {
        if (action === 'remove') {
          window.setMenu(null);
        } else if (action === 'replace') {
          window.setMenu(listenerReplacement);
        } else {
          window.destroy();
        }
      });
      window.setMenu(outerReplacement);

      if (action === 'destroy') {
        await waitUntil(() => window.isDestroyed(), 'window destroyed');
      } else {
        await waitUntil(() => {
          const diagnostics = (window as any)._getNativeCppWinUiMenuDiagnostics();
          return diagnostics.topLevelHeaderCount === (action === 'replace' ? 3 : 0);
        }, `${action} wins menu-will-close reentrancy`);
      }
    });
  }

  it('retains the replacement selected during menu-will-close', async () => {
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({ show: true });
    await window.loadURL('data:text/html,<input autofocus>');
    const original = createHeaderCountMenu(1);
    const outerReplacement = createHeaderCountMenu(2);
    let listenerReplacement: Menu | null = createHeaderCountMenu(3);
    const replacementWeakRef = new WeakRef(listenerReplacement);
    const submenu = original.items[0].submenu!;
    let opened = false;
    submenu.once('menu-will-show', () => {
      opened = true;
    });
    window.setMenu(original);
    await waitForDiagnostics(window);
    await sendAccessKey(window, '1');
    await waitUntil(() => opened, 'submenu opened before retention test');

    submenu.once('menu-will-close', () => {
      window.setMenu(listenerReplacement);
      listenerReplacement = null;
    });
    window.setMenu(outerReplacement);
    await setTimeout();
    process._linkedBinding('electron_common_v8_util').requestGarbageCollectionForTesting();
    await setTimeout();

    expect(replacementWeakRef.deref()).to.not.equal(undefined);
    const diagnostics = (window as any)._getNativeCppWinUiMenuDiagnostics();
    expect(diagnostics.topLevelHeaderCount).to.equal(3);
  });
});
