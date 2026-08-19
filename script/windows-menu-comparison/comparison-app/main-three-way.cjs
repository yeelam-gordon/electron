const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const {
  app,
  BaseWindow,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  WebContentsView,
  dialog,
  nativeImage,
  nativeTheme,
  screen
} = require('electron');

const packageJson = require('./package.json');
const comparison = packageJson.comparison;
const variants = new Set(['built-in', 'winui-lazy', 'native-cpp-winui']);
if (!comparison || !variants.has(comparison.variant)) {
  throw new Error('Invalid three-way menu comparison package metadata');
}

const variant = comparison.variant;
const isLazy = variant === 'winui-lazy';
const isNative = variant === 'native-cpp-winui';
const appTitle = comparison.title;
const variantDirectory = {
  'built-in': 'BuiltIn',
  'winui-lazy': 'WinUILazy',
  'native-cpp-winui': 'NativeCppWinUI'
}[variant];
const installRoot = path.dirname(process.execPath);
const comparisonRoot = path.dirname(installRoot);
const configuredUserDataRoot = process.env.ELECTRON_WINUI_COMPARISON_USER_DATA_ROOT;
const userDataPath = path.join(configuredUserDataRoot ?? path.join(comparisonRoot, 'UserData'), variantDirectory);
const statePath = path.join(userDataPath, 'comparison-state.json');
const logPath = path.join(userDataPath, 'comparison.log');
const requestedTheme = process.env.ELECTRON_WINUI_COMPARISON_THEME ?? 'light';
if (!['system', 'light', 'dark'].includes(requestedTheme)) {
  throw new Error(`Unsupported comparison theme: ${requestedTheme}`);
}

const benchmarkEnabled = process.env.ELECTRON_THREE_WAY_MENU_BENCHMARK === '1';
const benchmark = benchmarkEnabled
  ? {
      token: process.env.ELECTRON_THREE_WAY_MENU_TOKEN,
      setupMarkerPath: process.env.ELECTRON_THREE_WAY_MENU_SETUP_MARKER,
      firstVisibleMarkerPath: process.env.ELECTRON_THREE_WAY_MENU_FIRST_VISIBLE_MARKER,
      menuReadyMarkerPath: process.env.ELECTRON_THREE_WAY_MENU_READY_MARKER,
      appVerificationPath: process.env.ELECTRON_THREE_WAY_MENU_APP_VERIFICATION,
      sampleDonePath: process.env.ELECTRON_THREE_WAY_MENU_SAMPLE_DONE,
      stopPath: process.env.ELECTRON_THREE_WAY_MENU_STOP
    }
  : null;
if (
  benchmark &&
  (!/^[A-Za-z0-9-]+$/.test(benchmark.token ?? '') ||
    Object.entries(benchmark)
      .filter(([key]) => key !== 'token')
      .some(([, value]) => !value))
) {
  throw new Error('Invalid three-way menu benchmark environment');
}

const smokeStopPath = process.env.ELECTRON_THREE_WAY_MENU_SMOKE_STOP;
const smokeAccelerator = process.env.ELECTRON_THREE_WAY_MENU_SMOKE_ACCELERATOR === '1';
const smokeCommands = process.env.ELECTRON_THREE_WAY_MENU_SMOKE_COMMANDS === '1';
const smokeProtocol = {
  initialReady: process.env.ELECTRON_THREE_WAY_MENU_SMOKE_INITIAL_READY,
  initialContinue: process.env.ELECTRON_THREE_WAY_MENU_SMOKE_INITIAL_CONTINUE,
  fileReady: process.env.ELECTRON_THREE_WAY_MENU_SMOKE_FILE_READY,
  fileContinue: process.env.ELECTRON_THREE_WAY_MENU_SMOKE_FILE_CONTINUE,
  shellReady: process.env.ELECTRON_THREE_WAY_MENU_SMOKE_SHELL_READY,
  shellContinue: process.env.ELECTRON_THREE_WAY_MENU_SMOKE_SHELL_CONTINUE
};

Menu.setApplicationMenu(null);
app.setName(appTitle);
app.setPath('userData', userDataPath);
app.setAppUserModelId(`com.microsoft.dynwinrt.electroncomparison.${variant.replaceAll('-', '')}`);
nativeTheme.themeSource = requestedTheme;
fs.mkdirSync(userDataPath, { recursive: true });
fs.writeFileSync(logPath, '');

const timings = {
  processCreatedIso: new Date(performance.timeOrigin).toISOString(),
  processCreatedPerformanceTimeOriginMs: performance.timeOrigin
};
const menuCommands = [
  {
    menu: '&File',
    items: [
      {
        id: 'status',
        label: '&Status / accelerator',
        accelerator: 'CommandOrControl+Shift+S',
        payload: 'status-command-v1'
      },
      { type: 'separator' },
      {
        id: 'message-dialog',
        label: '&Message dialog...',
        payload: 'message-dialog-v1'
      },
      {
        id: 'file-picker',
        label: '&File picker...',
        payload: 'file-picker-v1'
      },
      {
        id: 'folder-picker',
        label: 'F&older picker...',
        payload: 'folder-picker-v1'
      },
      { type: 'separator' },
      {
        id: 'quit',
        label: '&Quit',
        accelerator: 'CommandOrControl+Q',
        payload: 'quit-v1'
      }
    ]
  },
  {
    menu: '&Shell',
    items: [
      {
        id: 'notification',
        label: 'Show &notification',
        payload: 'notification-v1'
      },
      {
        id: 'unavailable',
        label: '&Unavailable sample',
        payload: 'unavailable-v1',
        enabled: false
      },
      { type: 'separator' },
      {
        id: 'tray-balloon',
        label: 'Show tray &balloon',
        payload: 'tray-balloon-v1'
      },
      {
        id: 'tray-menu',
        label: 'Show tray &menu',
        payload: 'tray-menu-v1'
      }
    ]
  }
];

let mainWindow;
let applicationMenu;
let tray;
let notification;
let currentPhase = 'starting';
let lastAction = 'starting';
let lastCommand = null;
let statusInvocationCount = 0;
let stateWriteScheduled = false;
let shuttingDown = false;

function mark(name) {
  const key = `${name}PerformanceMs`;
  if (timings[key] !== undefined) return;
  timings[key] = Number(performance.now().toFixed(6));
  timings[`${name}Iso`] = new Date().toISOString();
}

function appendLog(level, message, details) {
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({
      time: new Date().toISOString(),
      level,
      message,
      ...(details === undefined ? {} : { details })
    })}\n`
  );
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeJsonImmutable(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const pending = `${filePath}.${process.pid}.pending`;
  fs.writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`, {
    flag: 'wx'
  });
  fs.linkSync(pending, filePath);
  fs.unlinkSync(pending);
}

async function waitForFile(filePath, description, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function relevantLoadedModules() {
  const markers = [
    `${path.sep}windows-ui-provider.cjs`,
    `${path.sep}generated${path.sep}`,
    `${path.sep}node_modules${path.sep}@microsoft${path.sep}dynwinrt${path.sep}`,
    `${path.sep}node_modules${path.sep}koffi${path.sep}`,
    `${path.sep}node_modules${path.sep}@koromix${path.sep}`
  ];
  return Object.keys(require.cache)
    .filter((modulePath) => markers.some((marker) => modulePath.toLowerCase().includes(marker.toLowerCase())))
    .sort();
}

function providerSnapshot() {
  if (!isLazy) {
    return {
      loaded: false,
      configured: false,
      relevantLoadedModules: relevantLoadedModules()
    };
  }
  const diagnostics = Menu.windowsUiProvider?.diagnostics;
  return {
    loaded: true,
    configured: true,
    name: Menu.windowsUiProvider?.name,
    menu: Menu.windowsUiProvider?.renderer,
    initializationStrategy: diagnostics?.initializationStrategy,
    initializedLayers: diagnostics ? [...diagnostics.initializedLayers] : [],
    activeHostCount: Menu.windowsUiProvider?.activeHostCount,
    rendererReplacement: mainWindow
      ? Menu.windowsUiProvider?.getWindowRendererReplacementState?.(mainWindow.owner)
      : null,
    relevantLoadedModules: relevantLoadedModules()
  };
}

function nativeMenuDiagnostics() {
  if (isLazy) return null;
  return mainWindow?.owner?._getNativeCppWinUiMenuDiagnostics?.() ?? null;
}

function currentLayout() {
  try {
    return mainWindow?.getLayoutSnapshot?.() ?? null;
  } catch {
    return null;
  }
}

function currentTitle() {
  try {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow.getTitle() : appTitle;
  } catch {
    return appTitle;
  }
}

function stateValue(phase = currentPhase) {
  return {
    schemaVersion: 3,
    phase,
    variant,
    pid: process.pid,
    title: currentTitle(),
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    userDataPath: app.getPath('userData'),
    requestedTheme,
    windowArchitecture: mainWindow?.architecture ?? null,
    windowBounds: mainWindow && !mainWindow.isDestroyed() ? mainWindow.owner.getBounds() : null,
    contentBounds: mainWindow && !mainWindow.isDestroyed() ? mainWindow.owner.getContentBounds() : null,
    layout: currentLayout(),
    timings,
    menuModel: menuCommands,
    menuDiagnostics: nativeMenuDiagnostics(),
    provider: providerSnapshot(),
    statusInvocationCount,
    lastCommand,
    lastAction,
    updatedAt: new Date().toISOString()
  };
}

function writeState(phase = currentPhase) {
  currentPhase = phase;
  writeJsonAtomic(statePath, stateValue(phase));
}

function scheduleStateWrite() {
  if (stateWriteScheduled || shuttingDown) return;
  stateWriteScheduled = true;
  setImmediate(() => {
    stateWriteScheduled = false;
    if (mainWindow && !mainWindow.isDestroyed()) writeState();
  });
}

function fail(error) {
  const normalized = error instanceof Error ? error : new Error(String(error));
  currentPhase = 'failed';
  lastAction = normalized.message;
  appendLog('error', normalized.message, normalized.stack);
  try {
    writeState('failed');
  } catch {}
  console.error(normalized);
  if (app.isReady()) app.exit(1);
  else process.exitCode = 1;
}

function createComparisonWindow() {
  const iconPath = path.join(installRoot, comparison.iconFile);
  const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;
  const options = {
    width: 980,
    height: 720,
    minWidth: 420,
    minHeight: 480,
    title: benchmark ? `Three-way menu benchmark ${benchmark.token}` : appTitle,
    show: false,
    ...(icon?.isEmpty() === false ? { icon } : {})
  };
  const webPreferences = {
    contextIsolation: true,
    sandbox: true
  };

  if (!isLazy) {
    const owner = new BrowserWindow({ ...options, webPreferences });
    for (const event of ['resize', 'resized', 'move', 'moved', 'maximize', 'unmaximize', 'restore']) {
      owner.on(event, scheduleStateWrite);
    }
    return {
      architecture: isNative
        ? 'BrowserWindow with strict native C++ WinUI application menu'
        : 'BrowserWindow with Electron Views application menu',
      owner,
      webContents: owner.webContents,
      loadFile(filePath) {
        return owner.loadFile(filePath);
      },
      getTitle() {
        return owner.getTitle();
      },
      setTitle(title) {
        owner.setTitle(title);
      },
      show() {
        owner.show();
      },
      isDestroyed() {
        return owner.isDestroyed();
      },
      destroy() {
        if (!owner.isDestroyed()) owner.destroy();
      },
      getLayoutSnapshot() {
        return {
          ownerContentBoundsDip: owner.getContentBounds(),
          webContentsBoundsDip: owner.getContentBounds(),
          providerLayout: null
        };
      }
    };
  }

  const owner = new BaseWindow(options);
  const view = new WebContentsView({ webPreferences });
  owner.contentView.addChildView(view);
  let menuInsetDip = 0;
  let providerLayout = null;
  let disposed = false;
  const layoutEvents = ['resize', 'resized', 'move', 'moved', 'maximize', 'unmaximize', 'restore'];

  function layoutWebContents() {
    if (disposed || owner.isDestroyed()) return;
    const bounds =
      providerLayout?.clientWidthPixels > 0 && providerLayout?.clientHeightPixels > 0
        ? {
            width: providerLayout.clientWidthPixels / providerLayout.scaleFactor,
            height: providerLayout.clientHeightPixels / providerLayout.scaleFactor
          }
        : owner.getContentBounds();
    const top = Math.max(0, Math.ceil(menuInsetDip));
    view.setBounds({
      x: 0,
      y: top,
      width: Math.max(0, Math.floor(bounds.width)),
      height: Math.max(0, Math.floor(bounds.height) - top)
    });
  }

  function handleDisplayMetricsChanged() {
    layoutWebContents();
  }

  for (const event of layoutEvents) {
    owner.on(event, layoutWebContents);
    owner.on(event, scheduleStateWrite);
  }
  screen.on('display-metrics-changed', handleDisplayMetricsChanged);
  owner.on('closed', () => {
    disposed = true;
    screen.removeListener('display-metrics-changed', handleDisplayMetricsChanged);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });
  layoutWebContents();

  return {
    architecture: 'BaseWindow + WebContentsView with one corrected WinUI provider renderer',
    owner,
    webContents: view.webContents,
    loadFile(filePath) {
      return view.webContents.loadFile(filePath);
    },
    getTitle() {
      return owner.getTitle();
    },
    setTitle(title) {
      owner.setTitle(title);
    },
    show() {
      owner.show();
    },
    isDestroyed() {
      return owner.isDestroyed();
    },
    destroy() {
      if (!owner.isDestroyed()) owner.destroy();
    },
    setMenuLayout(layout) {
      providerLayout = layout;
      menuInsetDip = layout.insetDip;
      layoutWebContents();
      scheduleStateWrite();
    },
    getLayoutSnapshot() {
      const webContentsBoundsDip = view.getBounds();
      const scaleFactor = providerLayout?.scaleFactor ?? 1;
      return {
        ownerContentBoundsDip: owner.getContentBounds(),
        webContentsBoundsDip,
        providerLayout,
        webTopPixels: Math.round(webContentsBoundsDip.y * scaleFactor),
        menuBottomPixels: providerLayout?.hostBoundsPixels?.height ?? 0
      };
    }
  };
}

function ensureTray() {
  if (tray) return tray;
  const icon = nativeImage.createFromPath(path.join(__dirname, 'Assets', 'AppList.targetsize-24_altform-unplated.png'));
  tray = new Tray(icon);
  tray.setToolTip(appTitle);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: appTitle, enabled: false },
      { label: 'Show window', click: () => mainWindow.show() },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() }
    ])
  );
  return tray;
}

function recordCommand(id, payload) {
  lastCommand = {
    id,
    payload,
    recordedAt: new Date().toISOString()
  };
  lastAction = `${id}:${payload}`;
  appendLog('info', 'Menu command invoked', lastCommand);
  writeState('ready');
}

async function showStatus() {
  statusInvocationCount += 1;
  recordCommand('status', 'status-command-v1');
}

async function showMessageDialog() {
  recordCommand('message-dialog', 'message-dialog-v1');
  await dialog.showMessageBox(mainWindow.owner, {
    type: 'info',
    title: 'Three-way menu comparison',
    message: 'Shared command payload',
    detail: 'This command is identical in all three applications.',
    buttons: ['OK']
  });
}

async function showFilePicker() {
  recordCommand('file-picker', 'file-picker-v1');
  await dialog.showOpenDialog(mainWindow.owner, {
    title: 'Three-way menu file picker',
    properties: ['openFile']
  });
}

async function showFolderPicker() {
  recordCommand('folder-picker', 'folder-picker-v1');
  await dialog.showOpenDialog(mainWindow.owner, {
    title: 'Three-way menu folder picker',
    properties: ['openDirectory']
  });
}

async function showNotification() {
  recordCommand('notification', 'notification-v1');
  notification = new Notification({
    title: 'Three-way menu comparison',
    body: 'Shared notification command payload',
    silent: true
  });
  notification.show();
}

async function showTrayBalloon() {
  recordCommand('tray-balloon', 'tray-balloon-v1');
  ensureTray().displayBalloon({
    title: 'Three-way menu comparison',
    content: 'Shared tray balloon command payload',
    iconType: 'info'
  });
}

async function showTrayMenu() {
  recordCommand('tray-menu', 'tray-menu-v1');
  ensureTray().popUpContextMenu();
}

function action(name, callback) {
  return async () => {
    try {
      await callback();
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      lastAction = `${name} failed: ${normalized.message}`;
      appendLog('error', `${name} failed`, normalized.stack);
      writeState('ready-with-command-error');
    }
  };
}

function createApplicationMenu() {
  return Menu.buildFromTemplate([
    {
      label: '&File',
      submenu: [
        {
          label: '&Status / accelerator',
          accelerator: 'CommandOrControl+Shift+S',
          click: action('Status command', showStatus)
        },
        { type: 'separator' },
        {
          label: '&Message dialog...',
          click: action('Message dialog', showMessageDialog)
        },
        {
          label: '&File picker...',
          click: action('File picker', showFilePicker)
        },
        {
          label: 'F&older picker...',
          click: action('Folder picker', showFolderPicker)
        },
        { type: 'separator' },
        {
          label: '&Quit',
          accelerator: 'CommandOrControl+Q',
          click: () => {
            recordCommand('quit', 'quit-v1');
            app.quit();
          }
        }
      ]
    },
    {
      label: '&Shell',
      submenu: [
        {
          label: 'Show &notification',
          click: action('Notification', showNotification)
        },
        {
          label: '&Unavailable sample',
          enabled: false,
          click: () => {
            throw new Error('Disabled command was invoked');
          }
        },
        { type: 'separator' },
        {
          label: 'Show tray &balloon',
          click: action('Tray balloon', showTrayBalloon)
        },
        {
          label: 'Show tray &menu',
          click: action('Tray menu', showTrayMenu)
        }
      ]
    }
  ]);
}

function assertProviderSelection() {
  const provider = Menu.windowsUiProvider;
  if (!isLazy) {
    if (packageJson.electron?.windowsUi || provider) {
      throw new Error('Non-provider variant unexpectedly selected a provider');
    }
    return;
  }
  if (
    packageJson.electron?.windowsUi?.provider !== './windows-ui-provider.cjs' ||
    packageJson.electron.windowsUi.fallback !== 'error' ||
    !provider ||
    provider.name !== '@microsoft/electron-winui-poc' ||
    provider.renderer !== 'WinUI 3 MenuBar'
  ) {
    throw new Error('Corrected WinUI provider was not selected');
  }
}

async function waitForMenuReady() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (isLazy) {
      const provider = Menu.windowsUiProvider;
      const diagnostics = provider?.diagnostics;
      const replacement = provider?.getWindowRendererReplacementState?.(mainWindow.owner);
      const initializedLayers = [...(diagnostics?.initializedLayers ?? [])];
      if (
        provider?.activeHostCount === 1 &&
        diagnostics?.initializationStrategy?.strategy === 'lazy' &&
        diagnostics.initializationStrategy.locked &&
        initializedLayers.includes('base') &&
        initializedLayers.includes('xaml') &&
        replacement?.mode === 'winui-only-no-views-menu' &&
        replacement.active &&
        !replacement.electronViewsRendererActive &&
        !replacement.electronViewsRendererInstantiated &&
        replacement.nativeMenuAttachmentAttemptCount === 0 &&
        replacement.nativeMenuAttachmentCount === 0 &&
        replacement.menuInsetDip > 0 &&
        replacement.menuHeightSource !== 'platform-fallback'
      ) {
        return;
      }
    } else {
      const diagnostics = nativeMenuDiagnostics();
      const ready = isNative
        ? diagnostics?.renderer === 'native-cpp-winui' &&
          diagnostics?.buildIdentity === 'native-cpp-winui-only' &&
          diagnostics?.viewsApplicationMenuCompiled === false &&
          diagnostics?.nativeRendererActive === true &&
          diagnostics?.winuiMenuBarCount === 1 &&
          diagnostics?.topLevelHeaderCount === 2 &&
          diagnostics?.viewsMenuBarConstructionCount === 0 &&
          diagnostics?.viewsMenuBarAttachmentCount === 0 &&
          diagnostics?.viewsNativeMenuAttachmentCount === 0 &&
          diagnostics?.viewsSubmenuButtonCount === 0 &&
          diagnostics?.menuIsLoaded === true &&
          diagnostics?.lastError === ''
        : diagnostics?.renderer === 'chromium-views' &&
          diagnostics?.buildIdentity === 'builtin-views-only' &&
          diagnostics?.viewsApplicationMenuCompiled === true &&
          diagnostics?.viewsMenuBarAttached === true &&
          diagnostics?.viewsSubmenuButtonCount === 2 &&
          diagnostics?.winuiMenuBarCount === 0;
      if (ready) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${variant} menu readiness`);
}

function markerValue(kind) {
  return {
    schemaVersion: 1,
    kind,
    variant,
    token: benchmark?.token ?? null,
    pid: process.pid,
    writtenAtUtc: new Date().toISOString(),
    timings,
    windowArchitecture: mainWindow?.architecture ?? null,
    menuModel: menuCommands
  };
}

async function sendSmokeAccelerator() {
  if (!smokeAccelerator) return;
  await new Promise((resolve) => setTimeout(resolve, 500));
  mainWindow.webContents.focus();
  await mainWindow.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode: 'S',
    modifiers: ['control', 'shift']
  });
  await mainWindow.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode: 'S',
    modifiers: ['control', 'shift']
  });
  const deadline = Date.now() + 3000;
  while (statusInvocationCount < 1 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (statusInvocationCount < 1) {
    throw new Error('Synthetic menu accelerator did not invoke its callback');
  }
}

async function sendMenuKey(keyCode, modifiers = []) {
  mainWindow.webContents.focus();
  await mainWindow.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode,
    modifiers
  });
  await mainWindow.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode,
    modifiers
  });
}

async function runSmokeProtocol() {
  await sendSmokeAccelerator();
  if (smokeCommands) {
    await applicationMenu.items[0].submenu.items[0].click();
    if (statusInvocationCount < 2) {
      throw new Error('Direct menu command callback did not run');
    }
  }
  if (
    !smokeProtocol.initialReady ||
    !smokeProtocol.initialContinue ||
    !smokeProtocol.fileReady ||
    !smokeProtocol.fileContinue ||
    !smokeProtocol.shellReady ||
    !smokeProtocol.shellContinue
  ) {
    return;
  }

  writeJsonAtomic(smokeProtocol.initialReady, {
    schemaVersion: 1,
    phase: 'initial-ready',
    variant,
    pid: process.pid,
    writtenAtUtc: new Date().toISOString()
  });
  await waitForFile(smokeProtocol.initialContinue, 'smoke initial-state capture');

  await sendMenuKey('F', ['alt']);
  await new Promise((resolve) => setTimeout(resolve, 700));
  writeJsonAtomic(smokeProtocol.fileReady, {
    schemaVersion: 1,
    phase: 'file-menu-open',
    variant,
    pid: process.pid,
    writtenAtUtc: new Date().toISOString()
  });
  await waitForFile(smokeProtocol.fileContinue, 'smoke file-menu capture');

  await sendMenuKey('Escape');
  await new Promise((resolve) => setTimeout(resolve, 300));
  writeJsonAtomic(smokeProtocol.shellReady, {
    schemaVersion: 1,
    phase: 'shell-model-ready',
    variant,
    pid: process.pid,
    writtenAtUtc: new Date().toISOString()
  });
  await waitForFile(smokeProtocol.shellContinue, 'smoke shell-menu capture');
  await sendMenuKey('Escape');
}

async function waitForStopProtocol() {
  if (benchmark) {
    await waitForFile(benchmark.sampleDonePath, 'benchmark sample completion');
    await waitForFile(benchmark.stopPath, 'benchmark stop signal');
  } else if (smokeStopPath) {
    await waitForFile(smokeStopPath, 'smoke stop signal');
  } else {
    return;
  }
  tray?.destroy();
  mainWindow?.destroy();
  app.quit();
}

assertProviderSelection();
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

app
  .whenReady()
  .then(async () => {
    mark('appReady');
    mainWindow = createComparisonWindow();
    mark('windowCreated');
    mainWindow.webContents.on('page-title-updated', (event) => event.preventDefault());
    mainWindow.owner.once('show', () => {
      mark('firstVisible');
      lastAction = 'first-visible';
      writeState('first-visible');
      if (benchmark) {
        writeJsonImmutable(benchmark.firstVisibleMarkerPath, markerValue('first-visible'));
      }
    });

    await mainWindow.loadFile(path.join(__dirname, 'shared', 'index.html'));
    mark('pageLoaded');

    if (isLazy) {
      Menu.windowsUiProvider.configureWindowRendererReplacement(mainWindow.owner, {
        webContents: mainWindow.webContents,
        onLayout: (layout) => mainWindow.setMenuLayout(layout)
      });
    }
    mark('rendererConfigured');

    applicationMenu = createApplicationMenu();
    mark('menuModelBuilt');
    if (benchmark) {
      mark('commonSetupComplete');
      writeJsonImmutable(benchmark.setupMarkerPath, markerValue('common-setup-complete-before-menu-install'));
    }

    const menuInstallStart = performance.now();
    mainWindow.owner.setMenu(applicationMenu);
    timings.menuInstallReturnMs = Number((performance.now() - menuInstallStart).toFixed(6));
    mark('menuInstallReturned');

    mainWindow.show();
    await waitForMenuReady();
    mark('menuReady');
    lastAction = 'menu-ready';
    writeState('ready');

    if (benchmark) {
      writeJsonImmutable(benchmark.menuReadyMarkerPath, markerValue('menu-ready'));
      writeJsonAtomic(benchmark.appVerificationPath, {
        schemaVersion: 1,
        verificationComplete: true,
        verifiedAtUtc: new Date().toISOString(),
        ...stateValue('ready')
      });
    }

    await runSmokeProtocol();
    await waitForStopProtocol();
  })
  .catch(fail);

app.on('before-quit', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  lastAction = 'exiting';
  try {
    writeState('exiting');
  } catch {}
  tray?.destroy();
});

app.on('window-all-closed', () => app.quit());
