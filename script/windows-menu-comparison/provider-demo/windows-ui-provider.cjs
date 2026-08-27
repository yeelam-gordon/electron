const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const PROVIDER_NAME = '@microsoft/electron-winui-poc';
const PLATFORM_MENU_MEASURE_FALLBACK_DIP = 32;
const TEST_HIGH_CONTRAST_INTENT_ENV = 'ELECTRON_WINUI_PROVIDER_TEST_HIGH_CONTRAST_INTENT';
const INITIALIZATION_STRATEGY_ENV = 'ELECTRON_WINUI_PROVIDER_INITIALIZATION_STRATEGY';
const appRoot = fs.existsSync(path.join(__dirname, '.winapp')) ? __dirname : path.resolve(__dirname, '..');
const generatedRoot = path.join(appRoot, 'generated');
const nativeBin = path.join(appRoot, '.winapp', 'bin', process.arch === 'arm64' ? 'arm64' : 'x64');

let notificationManager;
let notificationRegistrationError;
let notificationRegistered = false;
let notificationRegistrationState = 'uninitialized';
let notificationActivationUnsubscribe;
let lastNotificationTag = '';
let nextNotificationId = 1;
let shuttingDown = false;
let shutdownComplete = false;
let shutdownPromise;
let allowQuit = false;
let electronHooksInstalled = false;
let patchedMenuClass;
let originalSetApplicationMenu;
let providerSetApplicationMenu;
let originalWindowSetMenu;
let providerWindowSetMenu;
let beforeQuitHandler;
let browserWindowCreatedHandler;
let displayMetricsChangedHandler;
let applicationMenuTransaction;
let notificationRemovalFailureInjected = false;
let failNextWindowMenuCommit = false;
let failNextApplicationMenuProjection = false;
let failNextApplicationMenuCleanup = false;
let failNextDialogHostSetup = false;
let failNextXamlInitializationAfterApplication = false;
let failNextNotificationRegistration = false;
let notificationRegistrationAttemptCount = 0;
const notificationManagerCalls = {
  activationSubscribe: 0,
  activationUnsubscribe: 0,
  register: 0,
  unregister: 0,
  show: 0,
  removeByTagAsync: 0,
  getAllAsync: 0
};

function isProviderShutdownCancellation(operation, error) {
  if (!operation?.providerShutdownAbort || !operation.controller.signal.aborted) {
    return false;
  }
  const numericCode = Number(error?.hresult ?? error?.code);
  const unsignedCode = Number.isFinite(numericCode) ? numericCode >>> 0 : null;
  if (
    error?.name === 'AbortError' ||
    error?.code === 'ABORT_ERR' ||
    error?.code === 'ERR_ELECTRON_WINUI_PROVIDER_SHUTDOWN_CANCELLED' ||
    unsignedCode === 0x800704c7 ||
    unsignedCode === 0x80004004
  ) {
    return true;
  }

  return /^(The operation was (?:aborted|cancell?ed)|Operation (?:aborted|cancell?ed)|This operation was aborted)(?:\.|\s*\(0x[0-9a-f]+\))?$/i.test(
    String(error?.message ?? error)
  );
}

function providerAbortPromise(signal, promise) {
  if (signal.aborted) {
    const error = new Error(`${PROVIDER_NAME}: operation canceled by provider shutdown`);
    error.code = 'ERR_ELECTRON_WINUI_PROVIDER_SHUTDOWN_CANCELLED';
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const error = new Error(`${PROVIDER_NAME}: operation canceled by provider shutdown`);
      error.code = 'ERR_ELECTRON_WINUI_PROVIDER_SHUTDOWN_CANCELLED';
      reject(error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
  });
}

function collectOperationResults(errors, operations, results) {
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (result.status !== 'rejected') continue;
    if (isProviderShutdownCancellation(operations[index], result.reason)) {
      if (!operations[index].expectedCancellationObserved) {
        operations[index].expectedCancellationObserved = true;
        expectedShutdownCancellationCount += 1;
      }
      continue;
    }
    errors.push(result.reason);
  }
}
let xamlApplicationCreateCount = 0;
let xamlDispatcherCreateCount = 0;
let xamlDispatcherShutdownCount = 0;
let initializationStrategy;
let initializationStrategyLocked = false;

const hosts = new Map();
const pendingWindowInitializations = new Map();
const projectableMenus = new WeakSet();
const createdWindows = new WeakSet();
const effectiveWindowMenus = new WeakMap();
const explicitWindowMenuDecisions = new WeakMap();
const rendererReplacementContracts = new WeakMap();
const activeRendererReplacementContracts = new Set();
const testWindowLayoutOverrides = new WeakMap();
const nativeMenuOperations = [];
const nativeMenuDiagnostics = {
  callCount: 0,
  requestedAttachmentCount: 0,
  attachmentAttemptCount: 0,
  attachmentCount: 0,
  preventedAttachmentCount: 0,
  rollbackCallCount: 0
};
let nextNativeMenuOperationId = 1;
const xamlRetained = [];
const notificationRetained = [];
const activeOperations = new Set();
const pendingHostDisposals = new Set();
const notificationsByTag = new Map();
const loadedGeneratedModules = new Set();
const runtimeLayerCleanup = Symbol('runtimeLayerCleanup');
let disposalYieldProbe;
const disposalYieldBoundaries = [];
const probedDisposalYieldBoundaries = [];
let expectedShutdownCancellationCount = 0;

function initializationFailure(error, cleanup) {
  Object.defineProperty(error, runtimeLayerCleanup, {
    configurable: true,
    value: cleanup
  });
  return error;
}

function createRuntimeLayer(name, initialize) {
  return {
    name,
    state: 'uninitialized',
    value: undefined,
    error: undefined,
    pendingError: undefined,
    cleanupPromise: undefined,
    initializationStack: undefined,
    ensure() {
      ensureOperationAllowed(`${name} runtime initialization`);
      if (this.state === 'initialized') return this.value;
      if (this.state === 'failed') throw this.error;
      if (this.state === 'cleaning-up') throw this.pendingError;
      if (this.state === 'disposed') {
        throw shutdownOperationError(`${name} runtime initialization`);
      }
      if (this.state === 'initializing') {
        throw new Error(`${PROVIDER_NAME}: recursive ${name} initialization`);
      }
      this.state = 'initializing';
      this.initializationStack = new Error(`${PROVIDER_NAME}: ${name} initialization`).stack;
      try {
        this.value = initialize();
        this.state = 'initialized';
        return this.value;
      } catch (error) {
        const cleanup = error[runtimeLayerCleanup];
        if (cleanup) {
          this.pendingError = error;
          this.state = 'cleaning-up';
          this.cleanupPromise = Promise.resolve()
            .then(cleanup)
            .then(
              () => {
                this.pendingError = undefined;
                this.error = error;
                this.state = 'failed';
              },
              (cleanupError) => {
                this.pendingError = undefined;
                this.error = new AggregateError(
                  [error, cleanupError],
                  `${PROVIDER_NAME}: ${name} initialization and cleanup failed`
                );
                this.state = 'failed';
                throw this.error;
              }
            );
        } else {
          this.error = error;
          this.state = 'failed';
        }
        throw error;
      }
    }
  };
}

const baseRuntimeLayer = createRuntimeLayer('base', () => {
  process.env.WINAPPSDK_BOOTSTRAP_DLL_PATH = path.join(nativeBin, 'Microsoft.WindowsAppRuntime.Bootstrap.dll');
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter);
  if (!pathEntries.some((entry) => entry.toLowerCase() === nativeBin.toLowerCase())) {
    process.env.PATH = `${nativeBin}${path.delimiter}${process.env.PATH ?? ''}`;
  }

  const dynwinrt = require('@microsoft/dynwinrt');
  dynwinrt.initWinappsdk(2, 3);
  dynwinrt.roInitialize(0);
  return { dynwinrt };
});

const xamlRuntimeLayer = createRuntimeLayer('xaml', () => {
  let dispatcherQueueController;
  let xamlApplication;
  try {
    baseRuntimeLayer.ensure();
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const Rect = koffi.struct('PROVIDER_RECT', {
      left: 'int32',
      top: 'int32',
      right: 'int32',
      bottom: 'int32'
    });
    const getClientRect = user32.func('bool __stdcall GetClientRect(void *hwnd, _Out_ PROVIDER_RECT *rect)');
    const getDpiForWindow = user32.func('uint32 __stdcall GetDpiForWindow(void *hwnd)');
    const DispatcherQueueController = loadGenerated('DispatcherQueueController');
    const Application = loadGenerated('Application');
    dispatcherQueueController = DispatcherQueueController.createOnCurrentThread();
    xamlDispatcherCreateCount += 1;
    xamlApplication = Application.create();
    xamlApplicationCreateCount += 1;
    if (failNextXamlInitializationAfterApplication) {
      failNextXamlInitializationAfterApplication = false;
      throw new Error(`${PROVIDER_NAME}: injected XAML failure after Application creation`);
    }
    const value = {
      getClientRect,
      getDpiForWindow,
      dispatcherQueueController,
      xamlApplication,
      DesktopWindowXamlSource: loadGenerated('DesktopWindowXamlSource'),
      MenuBar: loadGenerated('MenuBar'),
      MenuBarItem: loadGenerated('MenuBarItem'),
      MenuFlyoutItem: loadGenerated('MenuFlyoutItem'),
      MenuFlyoutSeparator: loadGenerated('MenuFlyoutSeparator'),
      AutomationProperties: loadGenerated('AutomationProperties'),
      Grid: loadGenerated('Grid'),
      XamlReader: loadGenerated('XamlReader'),
      ContentDialog: loadGenerated('ContentDialog'),
      ContentDialogButton: loadGenerated('ContentDialogButton'),
      ContentDialogResult: loadGenerated('ContentDialogResult'),
      TextBlock: loadGenerated('TextBlock'),
      TextWrapping: loadGenerated('TextWrapping'),
      VerticalAlignment: loadGenerated('VerticalAlignment'),
      FocusState: loadGenerated('FocusState'),
      ElementTheme: loadGenerated('ElementTheme'),
      VirtualKey: loadGenerated('VirtualKey'),
      VirtualKeyModifiers: loadGenerated('VirtualKeyModifiers'),
      KeyboardAccelerator: loadGenerated('KeyboardAccelerator')
    };
    installElectronHooks();
    xamlRetained.push(dispatcherQueueController, xamlApplication);
    return value;
  } catch (error) {
    const cleanup = async () => {
      xamlApplication = undefined;
      if (dispatcherQueueController) {
        await dispatcherQueueController.shutdownQueueAsync();
        xamlDispatcherShutdownCount += 1;
        dispatcherQueueController = undefined;
      }
    };
    throw initializationFailure(error, cleanup);
  }
});

const pickerRuntimeLayer = createRuntimeLayer('picker', () => {
  baseRuntimeLayer.ensure();
  return {
    FileOpenPicker: loadGenerated('FileOpenPicker'),
    FolderPicker: loadGenerated('FolderPicker')
  };
});

const notificationRuntimeLayer = createRuntimeLayer('notification', () => {
  let manager;
  try {
    baseRuntimeLayer.ensure();
    const AppNotificationManager = loadGenerated('AppNotificationManager');
    if (!AppNotificationManager.isSupported()) {
      throw new Error('Windows App SDK AppNotificationManager is not supported');
    }
    manager = AppNotificationManager.default_;
    const AppNotificationBuilder = loadGenerated('AppNotificationBuilder');
    notificationManager = manager;
    notificationRetained.push(manager);
    return {
      AppNotificationBuilder,
      notificationManager: manager
    };
  } catch (error) {
    notificationManager = undefined;
    notificationRetained.length = 0;
    throw error;
  }
});

const runtimeLayers = [baseRuntimeLayer, xamlRuntimeLayer, pickerRuntimeLayer, notificationRuntimeLayer];

function configuredInitializationStrategy() {
  const configured = process.env[INITIALIZATION_STRATEGY_ENV];
  if (configured === undefined || configured === '') return 'lazy';
  if (configured === 'lazy' || configured === 'eager') return configured;
  throw new Error(`${PROVIDER_NAME}: ${INITIALIZATION_STRATEGY_ENV} must be "lazy" or "eager"`);
}

function ensureRuntimeLayer(layer) {
  const configured = configuredInitializationStrategy();
  if (initializationStrategyLocked && configured !== initializationStrategy) {
    throw new Error(`${PROVIDER_NAME}: initialization strategy cannot change after runtime initialization began`);
  }
  if (!initializationStrategyLocked) {
    initializationStrategy = configured;
    initializationStrategyLocked = true;
  }
  if (initializationStrategy === 'eager') {
    for (const runtimeLayer of runtimeLayers) runtimeLayer.ensure();
  }
  return layer.ensure();
}

function unsupported(surface, detail) {
  return new Error(`${PROVIDER_NAME} ${surface} POC does not support ${detail}`);
}

function shutdownOperationError(operation) {
  return new Error(`${PROVIDER_NAME}: cannot start ${operation} after shutdown begins`);
}

function ensureOperationAllowed(operation) {
  if (shuttingDown || shutdownComplete) {
    throw shutdownOperationError(operation);
  }
}

function shutdownStarted() {
  return shuttingDown || shutdownComplete;
}

function cancelPendingWindowInitializations() {
  const windows = [...pendingWindowInitializations.keys()];
  for (const handle of pendingWindowInitializations.values()) {
    clearImmediate(handle);
  }
  pendingWindowInitializations.clear();
  return windows;
}

async function awaitDisposalBoundary(name, promise) {
  disposalYieldBoundaries.push(name);
  const probePromise = disposalYieldProbe
    ? new Promise((resolve, reject) => {
        setImmediate(() => {
          try {
            disposalYieldProbe(name);
            probedDisposalYieldBoundaries.push(name);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      })
    : Promise.resolve();
  const [result, probeResult] = await Promise.allSettled([Promise.resolve(promise), probePromise]);
  if (probeResult.status === 'rejected') throw probeResult.reason;
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

function collectDisposalError(errors, operation) {
  try {
    return operation();
  } catch (error) {
    errors.push(error);
    return undefined;
  }
}

async function settleDisposalBoundary(errors, name, promise) {
  try {
    return await awaitDisposalBoundary(name, promise);
  } catch (error) {
    errors.push(error);
    return undefined;
  }
}

function loadGenerated(name) {
  const generated = require(path.join(generatedRoot, `${name}.js`))[name];
  loadedGeneratedModules.add(name);
  return generated;
}

function registerNotificationManager() {
  if (notificationRegistered) return;
  if (notificationRegistrationState === 'failed') {
    throw notificationRegistrationError;
  }
  if (shutdownStarted()) {
    throw shutdownOperationError('AppNotification registration');
  }
  const { notificationManager: manager } = notificationRuntimeLayer.ensure();
  notificationRegistrationState = 'initializing';
  notificationRegistrationAttemptCount += 1;
  try {
    notificationManagerCalls.activationSubscribe += 1;
    notificationActivationUnsubscribe = manager.onNotificationInvoked((_sender, args) => {
      if (shuttingDown) return;
      const tag = args.arguments_?.get('electronWinUiTag');
      const notification = tag ? notificationsByTag.get(tag) : undefined;
      notification?.emit('click');
    });
    if (failNextNotificationRegistration) {
      failNextNotificationRegistration = false;
      throw new Error(`${PROVIDER_NAME}: injected AppNotification registration failure`);
    }
    notificationManagerCalls.register += 1;
    manager.register();
    notificationRegistered = true;
    notificationRegistrationState = 'initialized';
  } catch (error) {
    if (notificationActivationUnsubscribe) {
      notificationManagerCalls.activationUnsubscribe += 1;
      notificationActivationUnsubscribe();
    }
    notificationActivationUnsubscribe = undefined;
    notificationRegistrationError = error;
    notificationRegistrationState = 'failed';
    throw error;
  }
}

function electronApi() {
  return require('electron');
}

function setNativeWindowMenu(window, requestedMenu, { reason, rollback = false } = {}) {
  const replacement = rendererReplacementContracts.get(window);
  const requestedAttachment = requestedMenu != null;
  const nativeMenu = replacement ? null : requestedMenu;
  const attachmentAttempted = nativeMenu != null;
  const operation = {
    id: nextNativeMenuOperationId++,
    windowId: window.id,
    reason: reason ?? 'unspecified',
    rollback,
    replacementMode: Boolean(replacement),
    requestedAttachment,
    forwardedAttachment: attachmentAttempted,
    attachmentAttempted,
    attachmentCompleted: false,
    nativeMenuWasNull: nativeMenu === null,
    succeeded: false,
    error: null
  };

  nativeMenuDiagnostics.callCount += 1;
  if (requestedAttachment) {
    nativeMenuDiagnostics.requestedAttachmentCount += 1;
  }
  if (attachmentAttempted) {
    nativeMenuDiagnostics.attachmentAttemptCount += 1;
  }
  if (replacement && requestedAttachment) {
    nativeMenuDiagnostics.preventedAttachmentCount += 1;
  }
  if (rollback) nativeMenuDiagnostics.rollbackCallCount += 1;

  if (replacement) {
    replacement.nativeMenuCallCount += 1;
    if (requestedAttachment) {
      replacement.requestedNativeMenuAttachmentCount += 1;
      replacement.preventedNativeMenuAttachmentCount += 1;
    }
    if (attachmentAttempted) {
      replacement.nativeMenuAttachmentAttemptCount += 1;
    }
    if (rollback) replacement.nativeMenuRollbackCallCount += 1;
  }

  try {
    const result = originalWindowSetMenu.call(window, nativeMenu);
    operation.succeeded = true;
    if (attachmentAttempted) {
      operation.attachmentCompleted = true;
      nativeMenuDiagnostics.attachmentCount += 1;
      if (replacement) replacement.nativeMenuAttachmentCount += 1;
    }
    return result;
  } catch (error) {
    operation.error = error?.message ?? String(error);
    throw error;
  } finally {
    const recorded = Object.freeze(operation);
    nativeMenuOperations.push(recorded);
    replacement?.nativeMenuOperations.push(recorded);
  }
}

function installElectronHooks() {
  if (electronHooksInstalled) return;
  electronHooksInstalled = true;

  const { app, BaseWindow } = electronApi();
  originalWindowSetMenu = BaseWindow.prototype.setMenu;
  providerWindowSetMenu = function providerSetMenu(menu) {
    if (!createdWindows.has(this)) {
      const result = setNativeWindowMenu(this, menu, {
        reason: 'window-set-menu-unmanaged'
      });
      effectiveWindowMenus.set(this, menu);
      return result;
    }
    if (applicationMenuTransaction?.menu === menu) {
      const result = setNativeWindowMenu(this, menu, {
        reason: 'application-menu-transaction'
      });
      effectiveWindowMenus.set(this, menu);
      return result;
    }
    const previousMenu = effectiveWindowMenus.has(this)
      ? effectiveWindowMenus.get(this)
      : (patchedMenuClass?.getApplicationMenu() ?? null);
    const previousProjection = captureMenuProjection(this);
    const previousMenuPolicy = captureElectronMenuPolicy(this);
    if (menu) validateMenu(menu);
    let result;
    try {
      result = setNativeWindowMenu(this, menu, {
        reason: 'window-set-menu'
      });
      if (menu) {
        const projection = prepareMenuProjection(this, menu);
        commitMenuProjection(this, menu, projection, previousMenuPolicy);
      } else {
        removeMenuProjection(this);
      }
    } catch (error) {
      let rollbackError;
      try {
        setNativeWindowMenu(this, previousMenu, {
          reason: 'window-set-menu-rollback',
          rollback: true
        });
        restoreMenuProjection(this, previousProjection);
      } catch (failure) {
        rollbackError = failure;
      } finally {
        try {
          restoreElectronMenuPolicy(this, previousMenuPolicy);
        } catch (failure) {
          rollbackError = rollbackError
            ? new AggregateError([rollbackError, failure], `${PROVIDER_NAME}: window menu policy rollback failed`)
            : failure;
        }
      }
      if (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `${PROVIDER_NAME}: window menu projection failed and rollback failed`
        );
      }
      throw error;
    }
    effectiveWindowMenus.set(this, menu);
    explicitWindowMenuDecisions.set(this, menu);
    return result;
  };
  BaseWindow.prototype.setMenu = providerWindowSetMenu;

  browserWindowCreatedHandler = (_event, window) => {
    if (shutdownStarted()) return;
    createdWindows.add(window);
    const initialization = setImmediate(() => {
      pendingWindowInitializations.delete(window);
      if (shutdownStarted() || window.isDestroyed()) return;
      const hadEffectiveMenu = effectiveWindowMenus.has(window);
      const previousEffectiveMenu = hadEffectiveMenu ? effectiveWindowMenus.get(window) : undefined;
      const previousNativeMenu = hadEffectiveMenu
        ? previousEffectiveMenu
        : (patchedMenuClass?.getApplicationMenu() ?? null);
      const previousProjection = captureMenuProjection(window);
      const previousMenuPolicy = captureElectronMenuPolicy(window);
      let electronMenuChanged = false;
      try {
        if (!displayMetricsChangedHandler) {
          if (shutdownStarted()) return;
          displayMetricsChangedHandler = () => {
            for (const state of hosts.values()) {
              layoutHost(state, state.dialogActive);
            }
          };
          electronApi().screen.on('display-metrics-changed', displayMetricsChangedHandler);
          if (shutdownStarted()) {
            electronApi().screen.removeListener('display-metrics-changed', displayMetricsChangedHandler);
            displayMetricsChangedHandler = undefined;
            return;
          }
        }
        if (shutdownStarted() || explicitWindowMenuDecisions.has(window)) {
          return;
        }
        const menu = patchedMenuClass?.getApplicationMenu();
        if (!menu || shutdownStarted()) return;
        setNativeWindowMenu(window, menu, {
          reason: 'window-created-application-menu'
        });
        electronMenuChanged = true;
        if (shutdownStarted()) {
          throw shutdownOperationError('window menu initialization');
        }
        const projection = prepareMenuProjection(window, menu);
        if (shutdownStarted()) {
          throw shutdownOperationError('window menu initialization');
        }
        commitMenuProjection(window, menu, projection, previousMenuPolicy);
        effectiveWindowMenus.set(window, menu);
      } catch (error) {
        let rollbackError;
        try {
          if (electronMenuChanged) {
            setNativeWindowMenu(window, previousNativeMenu, {
              reason: 'window-created-rollback',
              rollback: true
            });
          }
          restoreMenuProjection(window, previousProjection);
          if (hadEffectiveMenu) {
            effectiveWindowMenus.set(window, previousEffectiveMenu);
          } else {
            effectiveWindowMenus.delete(window);
          }
        } catch (failure) {
          rollbackError = failure;
        } finally {
          try {
            restoreElectronMenuPolicy(window, previousMenuPolicy);
          } catch (failure) {
            rollbackError = rollbackError
              ? new AggregateError(
                  [rollbackError, failure],
                  `${PROVIDER_NAME}: queued window menu policy rollback failed`
                )
              : failure;
          }
        }
        if (shutdownStarted() && !rollbackError) return;
        const failure = rollbackError
          ? new AggregateError(
              [error, rollbackError],
              `${PROVIDER_NAME}: queued window initialization failed and rollback failed`
            )
          : error;
        console.error(`${PROVIDER_NAME}: queued window initialization failed`, failure);
        electronApi().app.exit(1);
      }
    });
    pendingWindowInitializations.set(window, initialization);
  };
  app.on('browser-window-created', browserWindowCreatedHandler);

  beforeQuitHandler = (event) => {
    if (allowQuit) return;
    event.preventDefault();
    void dispose()
      .then(() => {
        allowQuit = true;
        app.quit();
      })
      .catch((error) => {
        console.error(`${PROVIDER_NAME}: clean shutdown failed`, error);
        app.exit(1);
      });
  };
  app.on('before-quit', beforeQuitHandler);
}

function hwndOf(window) {
  if (!window || window.isDestroyed?.()) {
    throw new Error(`${PROVIDER_NAME}: a live BaseWindow is required`);
  }
  const bytes = window.getNativeWindowHandle();
  return process.arch === 'ia32' ? BigInt(bytes.readUInt32LE()) : bytes.readBigUInt64LE();
}

function clientMetrics(window) {
  const { getClientRect, getDpiForWindow } = ensureRuntimeLayer(xamlRuntimeLayer);
  const hwnd = hwndOf(window);
  const rect = {};
  if (!getClientRect(hwnd, rect)) {
    throw new Error(`${PROVIDER_NAME}: GetClientRect failed`);
  }
  const testOverride = testWindowLayoutOverrides.get(window);
  return {
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
    scale: testOverride?.scaleFactor ?? (getDpiForWindow(hwnd) || 96) / 96
  };
}

function visibleLabel(label) {
  return label.replace(/&/g, '');
}

function accessKey(label) {
  return label.match(/&(.)/)?.[1] ?? '';
}

function validateMenu(menu) {
  if (!menu || !Array.isArray(menu.items)) {
    throw unsupported('Menu', 'a non-Menu application menu');
  }
  menu.items.forEach((topItem, menuIndex) => {
    if (!['normal', 'submenu'].includes(topItem.type)) {
      throw unsupported('Menu', `top-level item type "${topItem.type}" at ${menuIndex}`);
    }
    if (topItem.icon) {
      throw unsupported('Menu', `top-level icon at ${menuIndex}`);
    }
    if (!topItem.submenu || !Array.isArray(topItem.submenu.items)) {
      throw unsupported('Menu', `top-level item ${menuIndex} without a submenu`);
    }
    topItem.submenu.items.forEach((item, itemIndex) => {
      if (item.submenu) {
        throw unsupported('Menu', `nested submenu at ${menuIndex}/${itemIndex}`);
      }
      if (!['normal', 'separator'].includes(item.type)) {
        throw unsupported('Menu', `item type "${item.type}" at ${menuIndex}/${itemIndex}`);
      }
      if (item.icon) {
        throw unsupported('Menu', `icon at ${menuIndex}/${itemIndex}`);
      }
    });
  });
}

function invokeMenuItem(item, window, { allowHidden = false } = {}) {
  if ((!item.visible && !(allowHidden && item.acceleratorWorksWhenHidden)) || !item.enabled || item.type !== 'normal') {
    return false;
  }
  const replacement = rendererReplacementContracts.get(window);
  item.click(
    {},
    window,
    replacement?.webContents ?? window.webContents ?? electronApi().webContents.getFocusedWebContents()
  );
  return true;
}

function focusRendererWebContents(window) {
  const webContents =
    hosts.get(window.id)?.webContents ?? rendererReplacementContracts.get(window)?.webContents ?? window.webContents;
  if (!webContents?.isDestroyed?.()) {
    webContents.focus();
    const state = hosts.get(window.id);
    if (state) state.rendererFocusReturnCount += 1;
    return true;
  }
  return false;
}

function restoreRendererFocusAfterMenu(window) {
  setImmediate(() => {
    if (!shuttingDown && !window.isDestroyed?.()) {
      focusRendererWebContents(window);
    }
  });
}

function parseKeyboardAccelerator(accelerator) {
  if (typeof accelerator !== 'string') return null;
  const { VirtualKey, VirtualKeyModifiers } = ensureRuntimeLayer(xamlRuntimeLayer);
  const parts = accelerator
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const keyToken = parts.pop().toUpperCase();
  let key;
  if (/^[A-Z]$/.test(keyToken)) {
    key = VirtualKey[keyToken];
  } else if (/^[0-9]$/.test(keyToken)) {
    key = VirtualKey[`Number${keyToken}`];
  } else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(keyToken)) {
    key = VirtualKey[keyToken];
  } else {
    key = {
      ENTER: VirtualKey.Enter,
      ESC: VirtualKey.Escape,
      ESCAPE: VirtualKey.Escape,
      SPACE: VirtualKey.Space,
      TAB: VirtualKey.Tab,
      DELETE: VirtualKey.Delete,
      BACKSPACE: VirtualKey.Back
    }[keyToken];
  }
  if (key === undefined) return null;

  let modifiers = VirtualKeyModifiers.None;
  for (const rawModifier of parts) {
    const modifier = rawModifier.toLowerCase();
    if (
      modifier === 'ctrl' ||
      modifier === 'control' ||
      modifier === 'commandorcontrol' ||
      modifier === 'cmdorctrl' ||
      modifier === 'command' ||
      modifier === 'cmd'
    ) {
      modifiers |= VirtualKeyModifiers.Control;
    } else if (modifier === 'shift') {
      modifiers |= VirtualKeyModifiers.Shift;
    } else if (modifier === 'alt' || modifier === 'option') {
      modifiers |= VirtualKeyModifiers.Menu;
    } else if (modifier === 'super') {
      modifiers |= VirtualKeyModifiers.Windows;
    } else {
      return null;
    }
  }
  return { key, modifiers };
}

function createMenuBar(window, menu, state) {
  validateMenu(menu);
  const {
    MenuBar,
    MenuBarItem,
    MenuFlyoutItem,
    MenuFlyoutSeparator,
    AutomationProperties,
    VerticalAlignment,
    Grid,
    XamlReader,
    KeyboardAccelerator
  } = ensureRuntimeLayer(xamlRuntimeLayer);

  const bar = new MenuBar();
  state.menuRetained.push(bar);
  state.menuNavigation = [];
  state.menuBarItems = [];
  state.menuAcceleratorUnsubscribes = [];
  bar.verticalAlignment = VerticalAlignment.Top;
  const testLayout = testWindowLayoutOverrides.get(window);
  if (testLayout?.menuHeightDip) {
    bar.minHeight = testLayout.menuHeightDip;
  }
  applyElementTheme(bar);
  AutomationProperties.setAutomationId(bar, 'ProviderWinUiApplicationMenu');
  AutomationProperties.setName(bar, 'Application menu rendered by WinUI 3');
  const root = Grid._fromNative(
    XamlReader.load(
      '<Grid xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"><Grid.RowDefinitions><RowDefinition Height="Auto" /><RowDefinition Height="*" /></Grid.RowDefinitions><Border Background="{ThemeResource SolidBackgroundFillColorBaseBrush}" /></Grid>'
    )
  );
  state.menuRetained.push(root);
  state.menuRoot = root;
  applyElementTheme(root);
  root.children.append(bar);

  menu.items.forEach((electronItem, menuIndex) => {
    if (!electronItem.visible) return;
    const barItem = new MenuBarItem();
    state.menuRetained.push(barItem);
    state.menuBarItems.push(barItem);
    barItem.title = visibleLabel(electronItem.label);
    barItem.isEnabled = electronItem.enabled;
    barItem.accessKey = accessKey(electronItem.label);
    if (electronItem.enabled) {
      state.menuNavigation.push({ item: electronItem, barItem });
    }
    AutomationProperties.setAutomationId(barItem, `ProviderWinUiMenu${menuIndex}`);
    AutomationProperties.setName(barItem, visibleLabel(electronItem.label));

    electronItem.submenu.items.forEach((child, childIndex) => {
      if (!child.visible) {
        if (child.type === 'normal' && child.enabled && child.accelerator && child.acceleratorWorksWhenHidden) {
          const parsedAccelerator = parseKeyboardAccelerator(child.accelerator);
          if (parsedAccelerator) {
            const keyboardAccelerator = new KeyboardAccelerator();
            keyboardAccelerator.key = parsedAccelerator.key;
            keyboardAccelerator.modifiers = parsedAccelerator.modifiers;
            const unsubscribeAccelerator = keyboardAccelerator.onInvoked((_sender, args) => {
              if (invokeMenuItem(child, window, { allowHidden: true })) {
                args.handled = true;
                restoreRendererFocusAfterMenu(window);
              }
            });
            state.menuRetained.push(keyboardAccelerator);
            state.menuAcceleratorUnsubscribes.push(unsubscribeAccelerator);
            bar.keyboardAccelerators.append(keyboardAccelerator);
          }
        }
        return;
      }
      if (child.type === 'separator') {
        const separator = new MenuFlyoutSeparator();
        state.menuRetained.push(separator);
        barItem.items.append(separator);
        return;
      }

      const flyoutItem = new MenuFlyoutItem();
      state.menuRetained.push(flyoutItem);
      flyoutItem.text = visibleLabel(child.label);
      flyoutItem.isEnabled = child.enabled;
      flyoutItem.accessKey = accessKey(child.label);
      if (child.accelerator) {
        flyoutItem.keyboardAcceleratorTextOverride = acceleratorDisplayText(child.accelerator);
        const parsedAccelerator = parseKeyboardAccelerator(child.accelerator);
        if (parsedAccelerator) {
          const keyboardAccelerator = new KeyboardAccelerator();
          keyboardAccelerator.key = parsedAccelerator.key;
          keyboardAccelerator.modifiers = parsedAccelerator.modifiers;
          keyboardAccelerator.isEnabled = child.enabled;
          const unsubscribeAccelerator = keyboardAccelerator.onInvoked((_sender, args) => {
            if (invokeMenuItem(child, window, { allowHidden: true })) {
              args.handled = true;
              restoreRendererFocusAfterMenu(window);
            }
          });
          state.menuRetained.push(keyboardAccelerator);
          state.menuAcceleratorUnsubscribes.push(unsubscribeAccelerator);
          flyoutItem.keyboardAccelerators.append(keyboardAccelerator);
        }
      }
      AutomationProperties.setAutomationId(flyoutItem, `ProviderWinUiMenu${menuIndex}Item${childIndex}`);
      AutomationProperties.setName(flyoutItem, visibleLabel(child.label));
      flyoutItem.onClick(() => {
        invokeMenuItem(child, window);
        restoreRendererFocusAfterMenu(window);
      });
      barItem.items.append(flyoutItem);
    });

    bar.items.append(barItem);
  });

  return bar;
}

function subscribeMenuEvents(state, bar) {
  const { VirtualKey } = ensureRuntimeLayer(xamlRuntimeLayer);
  const unsubscribeSize = bar.onSizeChanged(() => {
    if (state.menuBar !== bar || state.disposing || !state.menu || shuttingDown) {
      return;
    }
    const previous = state.measuredMenuHeightDip;
    updateMeasuredMenuHeight(state);
    if (state.measuredMenuHeightDip !== previous) {
      layoutHost(state, state.dialogActive);
    }
  });
  const unsubscribeKey = bar.onKeyDown((_sender, args) => {
    if (args.key !== VirtualKey.Escape) return;
    resetKeyboardNavigation(state);
    args.handled = true;
    if (!state.webContents.isDestroyed()) state.webContents.focus();
  });
  return () => {
    unsubscribeSize();
    unsubscribeKey();
    for (const unsubscribe of state.menuAcceleratorUnsubscribes ?? []) {
      unsubscribe();
    }
    state.menuAcceleratorUnsubscribes = [];
  };
}

function hasTestHighContrastIntent() {
  return Boolean(process.env.ELECTRON_WINUI_PROVIDER_TEST && process.env[TEST_HIGH_CONTRAST_INTENT_ENV] === '1');
}

function currentElementTheme() {
  const { ElementTheme } = ensureRuntimeLayer(xamlRuntimeLayer);
  const { nativeTheme } = electronApi();
  if (nativeTheme.shouldUseHighContrastColors || hasTestHighContrastIntent()) {
    return ElementTheme.Default;
  }
  if (nativeTheme.themeSource === 'system') return ElementTheme.Default;
  return nativeTheme.shouldUseDarkColors ? ElementTheme.Dark : ElementTheme.Light;
}

function applyElementTheme(element) {
  if (element) element.requestedTheme = currentElementTheme();
}

function installThemeIntegration(state) {
  state.themeHandler = () => {
    if (state.disposing || shuttingDown) return;
    applyElementTheme(state.menuRoot);
    applyElementTheme(state.menuBar);
    for (const element of state.dialogRetained) applyElementTheme(element);
  };
  electronApi().nativeTheme.on('updated', state.themeHandler);
}

function removeThemeIntegration(state) {
  if (!state.themeHandler) return;
  electronApi().nativeTheme.removeListener('updated', state.themeHandler);
  state.themeHandler = undefined;
}

function acceleratorMatches(accelerator, input) {
  if (typeof accelerator !== 'string' || input.type !== 'keyDown') return false;
  const parts = accelerator
    .toLowerCase()
    .split('+')
    .map((part) => part.trim());
  const key = parts.pop();
  const modifiers = new Set(parts);
  const has = (name) => modifiers.has(name);
  const commandOrControl = has('commandorcontrol') || has('cmdorctrl');
  return (
    String(input.key).toLowerCase() === key &&
    Boolean(input.control) === (has('ctrl') || has('control') || commandOrControl) &&
    Boolean(input.shift) === has('shift') &&
    Boolean(input.alt) === has('alt') &&
    Boolean(input.meta) === (has('cmd') || has('command') || has('super'))
  );
}

function acceleratorDisplayText(accelerator) {
  return accelerator
    .replace(/CommandOrControl|CmdOrCtrl/gi, 'Ctrl')
    .replace(/Command|Cmd/gi, 'Ctrl')
    .replace(/Super/gi, 'Win');
}

function installFocusIntegration(state) {
  state.takeFocusUnsubscribe = state.source.onTakeFocusRequested(() => {
    if (!state.webContents.isDestroyed()) state.webContents.focus();
  });
  state.inputHandler = (event, input) => {
    if (state.disposing || !state.menuBar || !state.menu) return;
    if (input.type === 'keyDown' && (input.key === 'Alt' || input.key === 'F10')) {
      if (state.menuNavigation.length === 0) return;
      state.keyboardNavigation = { header: 0, item: -1 };
      focusMenuHeader(state, 0);
      event.preventDefault();
      return;
    }
    if (input.type === 'keyDown' && state.keyboardNavigation) {
      const navigation = state.keyboardNavigation;
      const visibleHeaders = state.menuNavigation;
      if (visibleHeaders.length === 0) {
        resetKeyboardNavigation(state);
        return;
      }
      if (!Number.isInteger(navigation.header) || navigation.header < 0 || navigation.header >= visibleHeaders.length) {
        navigation.header = 0;
        navigation.item = -1;
      }
      if (input.key === 'Escape') {
        resetKeyboardNavigation(state);
        if (!state.webContents.isDestroyed()) state.webContents.focus();
        event.preventDefault();
        return;
      }
      if (input.key === 'ArrowLeft' || input.key === 'ArrowRight') {
        const direction = input.key === 'ArrowRight' ? 1 : -1;
        navigation.header = (navigation.header + direction + visibleHeaders.length) % visibleHeaders.length;
        navigation.item = -1;
        focusMenuHeader(state, navigation.header);
        event.preventDefault();
        return;
      }
      const items = visibleHeaders[navigation.header].item.submenu.items.filter(
        (item) => item.visible && item.enabled && item.type === 'normal'
      );
      if (navigation.item >= items.length) navigation.item = -1;
      if (input.key === 'ArrowDown' || input.key === 'ArrowUp') {
        if (items.length === 0) return;
        const direction = input.key === 'ArrowDown' ? 1 : -1;
        navigation.item =
          navigation.item < 0
            ? direction > 0
              ? 0
              : items.length - 1
            : (navigation.item + direction + items.length) % items.length;
        event.preventDefault();
        return;
      }
      if (input.key === 'Enter' && navigation.item >= 0) {
        const item = items[navigation.item];
        resetKeyboardNavigation(state);
        event.preventDefault();
        invokeMenuItem(item, state.window);
        restoreRendererFocusAfterMenu(state.window);
        return;
      }
    }
    for (const topItem of state.menu.items) {
      for (const child of topItem.submenu?.items ?? []) {
        if (
          child.enabled &&
          (child.visible || child.acceleratorWorksWhenHidden) &&
          acceleratorMatches(child.accelerator, input)
        ) {
          event.preventDefault();
          invokeMenuItem(child, state.window, { allowHidden: true });
          return;
        }
      }
    }
  };
  state.webContents.on('before-input-event', state.inputHandler);
}

function focusMenuHeader(state, index) {
  const header = state.menuNavigation[index];
  if (!header) {
    resetKeyboardNavigation(state);
    state.lastFocusEntrySucceeded = false;
    return false;
  }
  const focused = header.barItem.focus(ensureRuntimeLayer(xamlRuntimeLayer).FocusState.Keyboard);
  state.focusedHeader = focused ? index : -1;
  state.lastFocusEntrySucceeded = focused;
  if (focused) {
    state.focusEntryCount += 1;
  } else {
    resetKeyboardNavigation(state);
  }
  return focused;
}

function removeFocusIntegration(state) {
  state.takeFocusUnsubscribe?.();
  state.takeFocusUnsubscribe = undefined;
  if (state.inputHandler) {
    state.webContents.removeListener('before-input-event', state.inputHandler);
    state.inputHandler = undefined;
  }
}

function resetKeyboardNavigation(state) {
  state.keyboardNavigation = null;
  state.focusedHeader = -1;
}

function retainElectronMenuInset(window) {
  window.setAutoHideMenuBar?.(false);
  window.setMenuBarVisibility?.(true);
}

function detachElectronMenuRenderer(window) {
  setNativeWindowMenu(window, null, {
    reason: 'projected-menu-policy-detach'
  });
  window.setAutoHideMenuBar?.(false);
  window.setMenuBarVisibility?.(false);
}

function captureElectronMenuPolicy(window) {
  const hasAutoHideMenuBar = typeof window.isMenuBarAutoHide === 'function';
  const hasMenuBarVisibility = typeof window.isMenuBarVisible === 'function';
  return {
    hasAutoHideMenuBar,
    autoHideMenuBar: hasAutoHideMenuBar ? window.isMenuBarAutoHide() : undefined,
    hasMenuBarVisibility,
    menuBarVisibility: hasMenuBarVisibility ? window.isMenuBarVisible() : undefined
  };
}

function restoreElectronMenuPolicy(window, snapshot) {
  if (snapshot.hasAutoHideMenuBar) {
    window.setAutoHideMenuBar(snapshot.autoHideMenuBar);
  }
  if (snapshot.hasMenuBarVisibility) {
    window.setMenuBarVisibility(snapshot.menuBarVisibility);
  }
}

function restoreProjectedMenuPolicy(state) {
  if (!state.menuPolicySnapshot) return;
  if (!state.window.isDestroyed?.()) {
    restoreElectronMenuPolicy(state.window, state.menuPolicySnapshot);
  }
  state.menuPolicySnapshot = null;
  notifyRendererReplacementLayout(state, null);
}

function measuredMenuHeightDip(state, metrics) {
  if (!state.menu || !state.menuBar) return 0;
  const clientHeightDip = metrics.height / metrics.scale;
  const maximumHeightDip = Math.max(1, clientHeightDip - 1);
  const accept = (height, source) => {
    if (!Number.isFinite(height) || height <= 0 || height > maximumHeightDip) {
      if (Number.isFinite(height) && height > maximumHeightDip) {
        state.menuMeasureError = `Rejected ${source} ${height} DIP above client-derived maximum ${maximumHeightDip} DIP`;
      }
      return 0;
    }
    state.measuredMenuHeightDip = height;
    state.menuHeightSource = source;
    state.menuMeasureError = null;
    return height;
  };
  const actualHeight = Number(state.menuBar.actualHeight);
  const acceptedActualHeight = accept(actualHeight, 'actual-height');
  if (acceptedActualHeight) return acceptedActualHeight;
  try {
    state.menuBar.measure({
      width: Math.max(1, metrics.width / metrics.scale),
      height: Math.max(1, metrics.height / metrics.scale)
    });
    const desiredHeight = Number(state.menuBar.desiredSize?.height);
    const acceptedDesiredHeight = accept(desiredHeight, 'desired-size');
    if (acceptedDesiredHeight) return acceptedDesiredHeight;
    for (const item of state.menuBarItems ?? []) {
      const actualItemHeight = Number(item.actualHeight);
      const acceptedItemActualHeight = accept(actualItemHeight, 'menu-item-actual-height');
      if (acceptedItemActualHeight) return acceptedItemActualHeight;
      item.measure({
        width: Math.max(1, metrics.width / metrics.scale),
        height: Math.max(1, metrics.height / metrics.scale)
      });
      const itemHeight = Number(item.desiredSize?.height);
      const acceptedItemHeight = accept(itemHeight, 'menu-item-desired-size');
      if (acceptedItemHeight) return acceptedItemHeight;
    }
  } catch (error) {
    state.menuMeasureError = error.message;
  }
  state.measuredMenuHeightDip ||= Math.min(PLATFORM_MENU_MEASURE_FALLBACK_DIP, maximumHeightDip);
  state.menuHeightSource = 'platform-fallback';
  return state.measuredMenuHeightDip;
}

function updateMeasuredMenuHeight(state) {
  if (!state.menu || !state.menuBar || state.window.isDestroyed?.()) return 0;
  return measuredMenuHeightDip(state, clientMetrics(state.window));
}

function scheduleMenuMeasurement(state, bar) {
  for (const delay of [0, 25, 100, 250]) {
    const timer = setTimeout(() => {
      state.menuMeasureTimers.delete(timer);
      if (state.menuBar !== bar || state.disposing || !state.menu || shuttingDown) {
        return;
      }
      const previous = state.measuredMenuHeightDip;
      updateMeasuredMenuHeight(state);
      if (state.measuredMenuHeightDip !== previous) {
        layoutHost(state, state.dialogActive);
      }
    }, delay);
    state.menuMeasureTimers.add(timer);
  }
}

function menuHostHeight(state, metrics) {
  if (!state.menu) return 1;
  if (state.rendererReplacement) {
    return Math.round(measuredMenuHeightDip(state, metrics) * metrics.scale);
  }
  const contentBounds = state.window.getContentBounds?.();
  const nativeInset = contentBounds ? metrics.height - Math.round(contentBounds.height * metrics.scale) : 0;
  return nativeInset > 0 ? nativeInset : Math.round(measuredMenuHeightDip(state, metrics) * metrics.scale);
}

function notifyRendererReplacementLayout(state, metrics) {
  const replacement = state.rendererReplacement;
  if (!replacement) return;
  const insetDip = metrics && state.menu ? measuredMenuHeightDip(state, metrics) : 0;
  const layout = metrics
    ? Object.freeze({
        mode: 'winui-only-no-views-menu',
        insetDip,
        insetPixels: Math.round(insetDip * metrics.scale),
        clientWidthPixels: metrics.width,
        clientHeightPixels: metrics.height,
        scaleFactor: metrics.scale,
        menuHeightSource: state.menuHeightSource,
        maximumMenuHeightDip: metrics.height / metrics.scale - 1,
        hostBoundsPixels: Object.freeze({
          x: 0,
          y: 0,
          width: metrics.width,
          height: Math.round(insetDip * metrics.scale)
        }),
        popupPlacement: Object.freeze({
          constrainedToWorkArea: true,
          anchorTopPixels: 0,
          anchorBottomPixels: Math.round(insetDip * metrics.scale)
        })
      })
    : Object.freeze({
        mode: 'winui-only-no-views-menu',
        insetDip: 0,
        insetPixels: 0,
        clientWidthPixels: 0,
        clientHeightPixels: 0,
        scaleFactor: 1
      });
  replacement.lastLayout = layout;
  replacement.onLayout(layout);
}

function applyProjectedMenuPolicy(state) {
  if (state.rendererReplacement) {
    detachElectronMenuRenderer(state.window);
  } else {
    retainElectronMenuInset(state.window);
  }
}

function rendererReplacementState(window) {
  const replacement = rendererReplacementContracts.get(window);
  if (!replacement) return null;
  const host = hosts.get(replacement.windowId);
  return Object.freeze({
    mode: 'winui-only-no-views-menu',
    configured: true,
    active: Boolean(host?.menu),
    electronViewsRendererActive: false,
    electronViewsRendererInstantiated: replacement.nativeMenuAttachmentCount > 0,
    nativeMenuAttachmentCount: replacement.nativeMenuAttachmentCount,
    nativeMenuAttachmentAttemptCount: replacement.nativeMenuAttachmentAttemptCount,
    requestedNativeMenuAttachmentCount: replacement.requestedNativeMenuAttachmentCount,
    preventedNativeMenuAttachmentCount: replacement.preventedNativeMenuAttachmentCount,
    nativeMenuCallCount: replacement.nativeMenuCallCount,
    nativeMenuRollbackCallCount: replacement.nativeMenuRollbackCallCount,
    nativeMenuOperations: Object.freeze([...replacement.nativeMenuOperations]),
    menuInsetDip: host?.menu ? host.measuredMenuHeightDip : 0,
    menuHeightSource: host?.menuHeightSource ?? null,
    menuMeasureError: host?.menuMeasureError ?? null,
    xamlRasterizationScale: host?.menuBar?.xamlRoot?.rasterizationScale ?? null,
    requestedElementTheme:
      hasTestHighContrastIntent() || electronApi().nativeTheme.shouldUseHighContrastColors
        ? 'Default'
        : electronApi().nativeTheme.themeSource,
    layout: replacement.lastLayout
  });
}

function configureWindowRendererReplacement(window, options = {}) {
  ensureOperationAllowed('a menu renderer-replacement contract');
  if (!window || window.isDestroyed?.()) {
    throw new Error(`${PROVIDER_NAME}: a live BaseWindow is required`);
  }
  if (
    !options.webContents ||
    typeof options.webContents.on !== 'function' ||
    typeof options.webContents.removeListener !== 'function'
  ) {
    throw new TypeError(`${PROVIDER_NAME}: renderer replacement requires the displayed WebContentsView webContents`);
  }
  if (options.onLayout !== undefined && typeof options.onLayout !== 'function') {
    throw new TypeError(`${PROVIDER_NAME}: renderer replacement onLayout must be a function`);
  }
  if (hosts.has(window.id)) {
    throw new Error(`${PROVIDER_NAME}: configure renderer replacement before installing a menu`);
  }
  if (rendererReplacementContracts.has(window)) {
    throw new Error(`${PROVIDER_NAME}: renderer replacement is already configured for this window`);
  }

  const addedProjectableWindow = !createdWindows.has(window);
  const replacement = {
    window,
    windowId: window.id,
    webContents: options.webContents,
    onLayout: options.onLayout ?? (() => {}),
    lastLayout: undefined,
    addedProjectableWindow,
    nativeMenuCallCount: 0,
    requestedNativeMenuAttachmentCount: 0,
    nativeMenuAttachmentAttemptCount: 0,
    nativeMenuAttachmentCount: 0,
    preventedNativeMenuAttachmentCount: 0,
    nativeMenuRollbackCallCount: 0,
    nativeMenuOperations: [],
    disposed: false,
    closedHandler: undefined
  };
  replacement.closedHandler = () => {
    queueMicrotask(() => disposeRendererReplacementContract(replacement));
  };
  rendererReplacementContracts.set(window, replacement);
  activeRendererReplacementContracts.add(replacement);
  createdWindows.add(window);
  window.on('closed', replacement.closedHandler);

  return Object.freeze({
    mode: 'winui-only-no-views-menu',
    menuInsetDip: 0,
    get state() {
      return rendererReplacementState(window);
    },
    dispose() {
      if (replacement.disposed) return;
      const state = hosts.get(replacement.windowId);
      if (state?.menu && !replacement.window.isDestroyed?.()) {
        throw new Error(
          `${PROVIDER_NAME}: remove the projected menu before disposing its renderer-replacement contract`
        );
      }
      disposeRendererReplacementContract(replacement);
    }
  });
}

function disposeRendererReplacementContract(replacement) {
  if (replacement.disposed) return;
  replacement.disposed = true;
  const window = replacement.window;
  if (window && rendererReplacementContracts.get(window) === replacement) {
    rendererReplacementContracts.delete(window);
  }
  activeRendererReplacementContracts.delete(replacement);
  if (window && replacement.closedHandler) {
    window.removeListener?.('closed', replacement.closedHandler);
  }
  if (replacement.addedProjectableWindow && window) {
    createdWindows.delete(window);
  }
  if (window) testWindowLayoutOverrides.delete(window);
  replacement.closedHandler = undefined;
  replacement.window = null;
  replacement.webContents = null;
  replacement.onLayout = () => {};
  replacement.lastLayout = undefined;
}

function layoutHost(state, fillWindow = false) {
  if (state.window.isDestroyed() || !state.source || state.disposing || shuttingDown) {
    return;
  }
  const metrics = clientMetrics(state.window);
  state.source.siteBridge.overrideScale = metrics.scale;
  const hostHeight = menuHostHeight(state, metrics);
  const shouldFillWindow = fillWindow || state.dialogActive;
  state.source.siteBridge.moveAndResize({
    x: 0,
    y: 0,
    width: metrics.width,
    height: shouldFillWindow ? metrics.height : hostHeight
  });
  state.source.siteBridge.show();
  if (state.rendererReplacement) {
    state.source.siteBridge.moveInZOrderAtTop();
  }
  notifyRendererReplacementLayout(state, metrics);
}

function ensureHost(window, menu) {
  ensureOperationAllowed('a native window host');
  const { DesktopWindowXamlSource } = ensureRuntimeLayer(xamlRuntimeLayer);
  let state = hosts.get(window.id);
  if (state) return state;

  state = {
    window,
    windowId: window.id,
    webContents: rendererReplacementContracts.get(window)?.webContents ?? window.webContents,
    rendererReplacement: rendererReplacementContracts.get(window),
    menu,
    source: new DesktopWindowXamlSource(),
    menuRoot: null,
    menuBar: null,
    menuRetained: [],
    dialogRetained: [],
    dialogActive: false,
    operations: new Set(),
    disposing: false,
    menuNavigation: [],
    menuBarItems: [],
    menuAcceleratorUnsubscribes: [],
    keyboardNavigation: null,
    focusedHeader: -1,
    lastFocusEntrySucceeded: false,
    focusEntryCount: 0,
    rendererFocusReturnCount: 0,
    menuPolicySnapshot: null,
    measuredMenuHeightDip: 0,
    menuHeightSource: 'unmeasured',
    menuMeasureError: null,
    menuMeasureTimers: new Set(),
    menuEventUnsubscribe: undefined,
    themeHandler: undefined
  };
  if (!state.webContents) {
    throw new Error(
      `${PROVIDER_NAME}: BaseWindow menu projection requires an explicit renderer-replacement webContents contract`
    );
  }
  try {
    state.source.initialize({ value: hwndOf(window) });
    state.source.shouldConstrainPopupsToWorkArea = true;
    hosts.set(window.id, state);

    state.layoutHandler = () => layoutHost(state, state.dialogActive);
    state.closedHandler = () => {
      void disposeHostState(state).catch((error) => {
        console.error(`${PROVIDER_NAME}: failed to dispose destroyed window host`, error);
        electronApi().app.exit(1);
      });
    };
    for (const event of [
      'resize',
      'resized',
      'move',
      'moved',
      'maximize',
      'unmaximize',
      'restore',
      'enter-full-screen',
      'leave-full-screen'
    ]) {
      window.on(event, state.layoutHandler);
    }
    window.on('closed', state.closedHandler);
    installFocusIntegration(state);
    installThemeIntegration(state);
    return state;
  } catch (error) {
    hosts.delete(state.windowId);
    for (const event of [
      'resize',
      'resized',
      'move',
      'moved',
      'maximize',
      'unmaximize',
      'restore',
      'enter-full-screen',
      'leave-full-screen'
    ]) {
      window.removeListener?.(event, state.layoutHandler);
    }
    window.removeListener?.('closed', state.closedHandler);
    removeFocusIntegration(state);
    removeThemeIntegration(state);
    state.source?.siteBridge?.hide();
    state.source?.close();
    state.source = null;
    throw error;
  }
}

function prepareMenuProjection(window, menu) {
  if (shuttingDown) {
    throw new Error(`${PROVIDER_NAME}: cannot install a menu during shutdown`);
  }
  validateMenu(menu);
  ensureRuntimeLayer(xamlRuntimeLayer);
  ensureHost(window, menu);
  const prepared = { menuRetained: [] };
  prepared.menuBar = createMenuBar(window, menu, prepared);
  return prepared;
}

function commitMenuProjection(window, menu, projection, originalMenuPolicy = captureElectronMenuPolicy(window)) {
  const state = ensureHost(window, menu);
  if (!state.menuPolicySnapshot) {
    state.menuPolicySnapshot = originalMenuPolicy;
  }
  const previousMenuEventUnsubscribe = state.menuEventUnsubscribe;
  resetKeyboardNavigation(state);
  state.menu = menu;
  state.menuRetained = projection.menuRetained;
  state.menuNavigation = projection.menuNavigation;
  state.menuBarItems = projection.menuBarItems;
  state.menuAcceleratorUnsubscribes = projection.menuAcceleratorUnsubscribes;
  state.menuRoot = projection.menuRoot;
  state.menuBar = projection.menuBar;
  state.menuEventUnsubscribe = subscribeMenuEvents(state, projection.menuBar);
  state.source.content = state.menuRoot;
  if (failNextWindowMenuCommit && !applicationMenuTransaction) {
    failNextWindowMenuCommit = false;
    throw new Error(`${PROVIDER_NAME}: injected window menu commit failure`);
  }
  applyProjectedMenuPolicy(state);
  layoutHost(state);
  scheduleMenuMeasurement(state, state.menuBar);
  previousMenuEventUnsubscribe?.();
}

function captureMenuProjection(window) {
  const state = hosts.get(window.id);
  if (!state) return null;
  return {
    state,
    menu: state.menu,
    menuRoot: state.menuRoot,
    menuBar: state.menuBar,
    menuRetained: state.menuRetained,
    menuNavigation: state.menuNavigation,
    menuBarItems: state.menuBarItems,
    menuAcceleratorUnsubscribes: state.menuAcceleratorUnsubscribes,
    keyboardNavigation: state.keyboardNavigation ? { ...state.keyboardNavigation } : null,
    focusedHeader: state.focusedHeader,
    menuPolicySnapshot: state.menuPolicySnapshot,
    measuredMenuHeightDip: state.measuredMenuHeightDip,
    menuHeightSource: state.menuHeightSource,
    menuEventUnsubscribe: state.menuEventUnsubscribe
  };
}

function restoreMenuProjection(window, snapshot) {
  const current = hosts.get(window.id);
  if (!snapshot) {
    if (current) void disposeHostState(current);
    return;
  }
  const state = snapshot.state;
  state.menu = snapshot.menu;
  state.menuRoot = snapshot.menuRoot;
  state.menuBar = snapshot.menuBar;
  state.menuRetained = snapshot.menuRetained;
  state.menuNavigation = snapshot.menuNavigation;
  state.menuBarItems = snapshot.menuBarItems;
  state.menuAcceleratorUnsubscribes = snapshot.menuAcceleratorUnsubscribes;
  state.menuPolicySnapshot = snapshot.menuPolicySnapshot;
  state.measuredMenuHeightDip = snapshot.measuredMenuHeightDip;
  state.menuHeightSource = snapshot.menuHeightSource;
  state.menuEventUnsubscribe?.();
  state.menuEventUnsubscribe = snapshot.menuEventUnsubscribe;
  state.source.content = snapshot.menuRoot;
  applyProjectedMenuPolicy(state);
  layoutHost(state, state.dialogActive);
  const navigation = snapshot.keyboardNavigation;
  if (
    navigation &&
    Number.isInteger(navigation.header) &&
    navigation.header >= 0 &&
    navigation.header < state.menuNavigation.length
  ) {
    state.keyboardNavigation = { ...navigation };
    focusMenuHeader(state, navigation.header);
  } else {
    resetKeyboardNavigation(state);
  }
}

function prepareApplicationMenuRemoval(state) {
  return {
    state,
    previousMenuEventUnsubscribe: state.menuEventUnsubscribe,
    dialogProjection: state.dialogActive ? prepareMenuProjection(state.window, { items: [] }) : null
  };
}

function applyApplicationMenuRemoval(removal) {
  const { state, dialogProjection } = removal;
  resetKeyboardNavigation(state);
  state.menu = null;
  if (state.dialogActive) {
    state.menuBar = dialogProjection.menuBar;
    state.menuRoot = dialogProjection.menuRoot;
    state.menuRetained = dialogProjection.menuRetained;
    state.menuNavigation = dialogProjection.menuNavigation;
    state.menuBarItems = dialogProjection.menuBarItems;
    state.menuAcceleratorUnsubscribes = dialogProjection.menuAcceleratorUnsubscribes;
    state.menuEventUnsubscribe = subscribeMenuEvents(state, dialogProjection.menuBar);
    state.source.content = state.menuRoot;
    layoutHost(state, true);
  } else {
    state.menuEventUnsubscribe = undefined;
    state.menuRoot = null;
    state.menuBar = null;
    state.menuRetained = [];
    state.menuNavigation = [];
    state.menuBarItems = [];
    state.menuAcceleratorUnsubscribes = [];
    state.source.content = null;
    state.source.siteBridge.hide();
  }
  restoreProjectedMenuPolicy(state);
  if (failNextApplicationMenuCleanup) {
    failNextApplicationMenuCleanup = false;
    throw new Error(`${PROVIDER_NAME}: injected application menu cleanup failure`);
  }
}

function finalizeApplicationMenuRemoval(removal) {
  removal.previousMenuEventUnsubscribe?.();
  removal.previousMenuEventUnsubscribe = undefined;
  if (removal.state.dialogActive) return;
  queueMicrotask(() => {
    const { state } = removal;
    if (hosts.get(state.windowId) !== state || state.menu || state.dialogActive) {
      return;
    }
    void disposeHostState(state).catch((error) => {
      console.error(`${PROVIDER_NAME}: failed to remove application menu host`, error);
      electronApi().app.exit(1);
    });
  });
}

function removeMenuProjection(window) {
  const state = hosts.get(window.id);
  if (!state) return;
  const dialogProjection = state.dialogActive ? prepareMenuProjection(window, { items: [] }) : null;
  resetKeyboardNavigation(state);
  state.menu = null;
  state.menuNavigation = [];
  restoreProjectedMenuPolicy(state);
  if (state.dialogActive) {
    state.menuEventUnsubscribe?.();
    state.menuBar = dialogProjection.menuBar;
    state.menuRoot = dialogProjection.menuRoot;
    state.menuRetained = dialogProjection.menuRetained;
    state.menuNavigation = dialogProjection.menuNavigation;
    state.menuBarItems = dialogProjection.menuBarItems;
    state.menuAcceleratorUnsubscribes = dialogProjection.menuAcceleratorUnsubscribes;
    state.menuEventUnsubscribe = subscribeMenuEvents(state, dialogProjection.menuBar);
    state.source.content = state.menuRoot;
    layoutHost(state, true);
    return;
  }
  void disposeHostState(state).catch((error) => {
    console.error(`${PROVIDER_NAME}: failed to remove window menu host`, error);
    electronApi().app.exit(1);
  });
}

async function disposeHost(window) {
  const state = hosts.get(window.id);
  if (!state) return;
  return disposeHostState(state);
}

function disposeHostState(state) {
  if (state.disposePromise) return state.disposePromise;
  const { window } = state;
  const errors = [];
  collectDisposalError(errors, () => restoreProjectedMenuPolicy(state));
  state.disposing = true;
  hosts.delete(state.windowId);
  collectDisposalError(errors, () => state.source?.siteBridge?.hide());
  for (const event of [
    'resize',
    'resized',
    'move',
    'moved',
    'maximize',
    'unmaximize',
    'restore',
    'enter-full-screen',
    'leave-full-screen'
  ]) {
    collectDisposalError(errors, () => window.removeListener?.(event, state.layoutHandler));
  }
  collectDisposalError(errors, () => window.removeListener?.('closed', state.closedHandler));
  collectDisposalError(errors, () => removeFocusIntegration(state));
  collectDisposalError(errors, () => removeThemeIntegration(state));
  collectDisposalError(errors, () => state.menuEventUnsubscribe?.());
  state.menuEventUnsubscribe = undefined;
  for (const timer of state.menuMeasureTimers) clearTimeout(timer);
  state.menuMeasureTimers.clear();
  const operations = [...state.operations];
  for (const operation of operations) {
    collectDisposalError(errors, () => operation.controller.abort());
  }

  let disposePromise;
  disposePromise = (async () => {
    const operationResults = await awaitDisposalBoundary(
      `host-operations:${state.windowId}`,
      Promise.allSettled(operations.map((operation) => operation.promise))
    );
    collectOperationResults(errors, operations, operationResults);
    collectDisposalError(errors, () => state.source?.close());
    state.source = null;
    state.menuRoot = null;
    state.menuBar = null;
    state.menuNavigation.length = 0;
    state.menuBarItems.length = 0;
    state.menuAcceleratorUnsubscribes.length = 0;
    state.menuRetained.length = 0;
    state.dialogRetained.length = 0;
    if (errors.length > 0) {
      throw new AggregateError(errors, `${PROVIDER_NAME}: window host disposal failed`);
    }
  })().finally(() => {
    pendingHostDisposals.delete(disposePromise);
  });
  state.disposePromise = disposePromise;
  pendingHostDisposals.add(disposePromise);
  return disposePromise;
}

function pickParentWindow(candidate) {
  const { BaseWindow } = electronApi();
  const window = candidate ?? BaseWindow.getFocusedWindow() ?? BaseWindow.getAllWindows()[0];
  if (!window) {
    throw new Error(`${PROVIDER_NAME}: no BaseWindow exists for native UI`);
  }
  return window;
}

function parseDialogArguments(args) {
  if (args.length === 1) {
    return { window: pickParentWindow(), options: args[0] ?? {} };
  }
  if (args.length === 2) {
    return {
      window: pickParentWindow(args[0]),
      options: args[1] ?? {}
    };
  }
  throw new TypeError('Expected options or window, options');
}

function trackOperation(state, externalSignal, executor, description = 'a native UI operation') {
  try {
    ensureOperationAllowed(description);
  } catch (error) {
    return Promise.reject(error);
  }
  const controller = new AbortController();
  const operation = {
    controller,
    promise: null,
    providerShutdownAbort: false,
    expectedCancellationObserved: false
  };
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  if (externalSignal?.aborted) controller.abort();

  activeOperations.add(operation);
  state?.operations.add(operation);
  operation.promise = Promise.resolve()
    .then(() => {
      ensureOperationAllowed(description);
      return executor(controller.signal);
    })
    .catch((error) => {
      if (isProviderShutdownCancellation(operation, error) && !operation.expectedCancellationObserved) {
        operation.expectedCancellationObserved = true;
        expectedShutdownCancellationCount += 1;
      }
      throw error;
    })
    .finally(() => {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      state?.operations.delete(operation);
      activeOperations.delete(operation);
    });
  return operation.promise;
}

function textBlock(text, state, { title = false } = {}) {
  const { TextBlock, TextWrapping, XamlReader } = ensureRuntimeLayer(xamlRuntimeLayer);
  const block = title
    ? TextBlock._fromNative(
        XamlReader.load(
          '<TextBlock xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" Style="{StaticResource SubtitleTextBlockStyle}" TextWrapping="Wrap" />'
        )
      )
    : new TextBlock();
  state.dialogRetained.push(block);
  block.text = text;
  block.textWrapping = TextWrapping.Wrap;
  return block;
}

async function waitForXamlRoot(state, signal) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (signal.aborted) return null;
    const root = state.menuRoot?.xamlRoot ?? state.menuBar?.xamlRoot;
    if (root) return root;
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, 10);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
  if (signal.aborted) return null;
  throw new Error(`${PROVIDER_NAME}: WinUI XamlRoot did not become ready`);
}

function validateMessageBoxOptions(options) {
  const unsupportedKeys = [
    ['checkboxLabel', options.checkboxLabel],
    ['checkboxChecked', options.checkboxChecked],
    ['icon', options.icon],
    ['textWidth', options.textWidth],
    ['noLink', options.noLink],
    ['normalizeAccessKeys', options.normalizeAccessKeys]
  ];
  for (const [key, value] of unsupportedKeys) {
    if (value !== undefined) throw unsupported('dialog.showMessageBox', key);
  }
  const buttons = options.buttons?.length ? options.buttons : ['OK'];
  if (!Array.isArray(buttons) || buttons.length > 3) {
    throw unsupported('dialog.showMessageBox', 'more than three buttons');
  }
  if (buttons.some((button) => typeof button !== 'string')) {
    throw new TypeError('Message box buttons must be strings');
  }
  for (const key of ['title', 'message', 'detail']) {
    if (options[key] !== undefined && typeof options[key] !== 'string') {
      throw new TypeError(`${key} must be a string`);
    }
  }
  const supportedTypes = new Set([undefined, 'none', 'info', 'error', 'question', 'warning']);
  if (!supportedTypes.has(options.type)) {
    throw unsupported('dialog.showMessageBox', `type "${options.type}"`);
  }
  return buttons;
}

async function showMessageBox(...args) {
  ensureOperationAllowed('dialog.showMessageBox');
  const { window, options } = parseDialogArguments(args);
  const buttons = validateMessageBoxOptions(options);
  const cancelId = Number.isInteger(options.cancelId) ? options.cancelId : buttons.length - 1;
  if (cancelId < 0 || cancelId >= buttons.length) {
    throw new RangeError('cancelId is outside the button array');
  }
  if (cancelId !== buttons.length - 1) {
    throw unsupported('dialog.showMessageBox', 'cancelId values other than the final button');
  }
  const defaultId = Number.isInteger(options.defaultId) ? options.defaultId : 0;
  if (defaultId < 0 || defaultId >= buttons.length) {
    throw new RangeError('defaultId is outside the button array');
  }
  if (options.signal?.aborted) {
    return { response: cancelId, checkboxChecked: false };
  }

  let state;
  let ownsDialog = false;
  try {
    state = ensureHost(window, null);
    if (state.dialogActive) {
      throw unsupported('dialog.showMessageBox', 'concurrent dialogs per window');
    }
    state.dialogActive = true;
    ownsDialog = true;
    if (!state.menuBar) {
      state.menuBar = createMenuBar(window, { items: [] }, state);
      state.source.content = state.menuRoot;
      if (failNextDialogHostSetup) {
        failNextDialogHostSetup = false;
        throw new Error(`${PROVIDER_NAME}: injected dialog host setup failure`);
      }
    }
    layoutHost(state, true);
    return await trackOperation(
      state,
      options.signal,
      async (signal) => {
        const { ContentDialog, ContentDialogButton, ContentDialogResult, AutomationProperties } =
          ensureRuntimeLayer(xamlRuntimeLayer);
        const dialog = new ContentDialog();
        state.dialogRetained.push(dialog);
        applyElementTheme(dialog);
        const onAbort = () => dialog.hide();
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          AutomationProperties.setAutomationId(dialog, 'ProviderContentDialog');
          AutomationProperties.setName(dialog, options.title || 'Message');
          dialog.title = textBlock(options.title || 'Message', state, {
            title: true
          });
          dialog.content = textBlock([options.message || '', options.detail || ''].filter(Boolean).join('\n\n'), state);
          const xamlRoot = await waitForXamlRoot(state, signal);
          if (!xamlRoot || signal.aborted) {
            return { response: cancelId, checkboxChecked: false };
          }
          dialog.xamlRoot = xamlRoot;

          if (buttons.length === 1) {
            dialog.closeButtonText = buttons[0];
          } else {
            dialog.primaryButtonText = buttons[0];
            if (buttons.length === 3) dialog.secondaryButtonText = buttons[1];
            dialog.closeButtonText = buttons[buttons.length - 1];
          }
          dialog.defaultButton =
            defaultId === 0 && buttons.length > 1
              ? ContentDialogButton.Primary
              : defaultId === 1 && buttons.length === 3
                ? ContentDialogButton.Secondary
                : ContentDialogButton.Close;

          const result = await dialog.showAsync();
          let response = cancelId;
          if (!signal.aborted && result === ContentDialogResult.Primary) {
            response = 0;
          }
          if (!signal.aborted && result === ContentDialogResult.Secondary) {
            response = 1;
          }
          return { response, checkboxChecked: false };
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
      'dialog.showMessageBox'
    );
  } finally {
    if (ownsDialog) {
      state.dialogRetained.length = 0;
      state.dialogActive = false;
      if (state.menu) {
        layoutHost(state);
      } else {
        await disposeHostState(state);
      }
    }
  }
}

function normalizedExtensions(filters) {
  if (filters === undefined || filters.length === 0) return ['*'];
  if (!Array.isArray(filters)) throw new TypeError('filters must be an array');
  const extensions = [];
  for (const filter of filters) {
    if (!filter || typeof filter.name !== 'string' || !Array.isArray(filter.extensions)) {
      throw new TypeError('Each filter needs a name and extensions array');
    }
    for (const extension of filter.extensions) {
      if (extension === '*') {
        extensions.push('*');
      } else if (typeof extension === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(extension)) {
        extensions.push(extension.startsWith('.') ? extension : `.${extension}`);
      } else {
        throw unsupported('dialog.showOpenDialog', `filter extension "${extension}"`);
      }
    }
  }
  return [...new Set(extensions)];
}

function vectorPaths(results) {
  if (!results) return [];
  const paths = [];
  for (let index = 0; index < results.size; index += 1) {
    paths.push(results.getAt(index).path);
  }
  return paths;
}

async function showOpenDialog(...args) {
  ensureOperationAllowed('dialog.showOpenDialog');
  const { window, options } = parseDialogArguments(args);
  const properties = options.properties ?? ['openFile'];
  if (!Array.isArray(properties)) {
    throw new TypeError('properties must be an array');
  }
  const allowed = new Set(['openFile', 'openDirectory', 'multiSelections']);
  const unsupportedProperty = properties.find((value) => !allowed.has(value));
  if (unsupportedProperty) {
    throw unsupported('dialog.showOpenDialog', `property "${unsupportedProperty}"`);
  }
  if (options.securityScopedBookmarks) {
    throw unsupported('dialog.showOpenDialog', 'securityScopedBookmarks');
  }
  if (options.message) {
    throw unsupported('dialog.showOpenDialog', 'message');
  }

  const openDirectory = properties.includes('openDirectory');
  const openFile = properties.includes('openFile') || !openDirectory;
  const multiple = properties.includes('multiSelections');
  if (openDirectory && openFile) {
    throw unsupported('dialog.showOpenDialog', 'combined openFile and openDirectory mode');
  }
  const windowId = { value: hwndOf(window) };
  const { FileOpenPicker, FolderPicker } = ensureRuntimeLayer(pickerRuntimeLayer);
  const state = hosts.get(window.id) ?? null;

  return trackOperation(
    state,
    undefined,
    async (signal) => {
      let filePaths;
      if (openDirectory) {
        const picker = new FolderPicker(windowId);
        picker.title = options.title || 'Open folder';
        if (options.buttonLabel) picker.commitButtonText = options.buttonLabel;
        if (options.defaultPath) picker.suggestedStartFolder = options.defaultPath;
        if (multiple) {
          filePaths = vectorPaths(await providerAbortPromise(signal, picker.pickMultipleFoldersAsync(signal)));
        } else {
          const result = await providerAbortPromise(signal, picker.pickSingleFolderAsync(signal));
          filePaths = result ? [result.path] : [];
        }
      } else {
        const picker = new FileOpenPicker(windowId);
        picker.title = options.title || 'Open';
        if (options.buttonLabel) picker.commitButtonText = options.buttonLabel;
        if (options.defaultPath) picker.suggestedStartFolder = options.defaultPath;
        for (const extension of normalizedExtensions(options.filters)) {
          picker.fileTypeFilter.append(extension);
        }
        if (multiple) {
          filePaths = vectorPaths(await providerAbortPromise(signal, picker.pickMultipleFilesAsync(signal)));
        } else {
          const result = await providerAbortPromise(signal, picker.pickSingleFileAsync(signal));
          filePaths = result ? [result.path] : [];
        }
      }

      return { canceled: filePaths.length === 0, filePaths };
    },
    'dialog.showOpenDialog'
  );
}

const dialogExport = {
  windowsUiProvider: null,
  showMessageBox,
  showOpenDialog,
  showMessageBoxSync() {
    throw unsupported('dialog', 'showMessageBoxSync');
  },
  showOpenDialogSync() {
    throw unsupported('dialog', 'showOpenDialogSync');
  },
  async showSaveDialog() {
    throw unsupported('dialog', 'showSaveDialog');
  },
  showSaveDialogSync() {
    throw unsupported('dialog', 'showSaveDialogSync');
  },
  showErrorBox(title, content) {
    process.stderr.write(`${PROVIDER_NAME} showErrorBox (stderr-only emergency path)\n${title}\n${content}\n`);
  },
  async showCertificateTrustDialog() {
    throw unsupported('dialog', 'showCertificateTrustDialog');
  }
};

function ensureNotificationsAvailable() {
  ensureOperationAllowed('a Notification operation');
  ensureRuntimeLayer(notificationRuntimeLayer);
  registerNotificationManager();
  if (!notificationRegistered || !notificationManager) {
    throw new Error(
      `${PROVIDER_NAME}: AppNotification is unavailable: ${
        notificationRegistrationError?.message ?? 'registration did not complete'
      }`
    );
  }
}

async function getNotificationHistory() {
  ensureNotificationsAvailable();
  return trackOperation(
    null,
    undefined,
    async (signal) => {
      notificationManagerCalls.getAllAsync += 1;
      const notifications = await notificationManager.getAllAsync(signal);
      const history = [];
      for (let index = 0; index < notifications.size; index += 1) {
        const notification = notifications.getAt(index);
        history.push({
          id: notification.id,
          tag: notification.tag,
          group: notification.group,
          payload: notification.payload
        });
      }
      return history;
    },
    'Notification history retrieval'
  );
}

class WinAppSdkNotification extends EventEmitter {
  static isSupported() {
    if (shutdownStarted()) return false;
    try {
      ensureRuntimeLayer(notificationRuntimeLayer);
      registerNotificationManager();
      return notificationRegistered;
    } catch (error) {
      notificationRegistrationError ??= error;
      if (notificationRegistrationState !== 'disposed') {
        notificationRegistrationState = 'failed';
      }
      return false;
    }
  }

  static get windowsUiProvider() {
    return notificationProviderInfo;
  }

  static getHistory() {
    throw unsupported('Notification', 'synchronous getHistory; use the provider diagnostic history promise');
  }

  static remove() {
    throw unsupported('Notification', 'static remove');
  }

  static removeAll() {
    throw unsupported('Notification', 'static removeAll');
  }

  static removeGroup() {
    throw unsupported('Notification', 'static removeGroup');
  }

  constructor(options = {}) {
    super();
    ensureNotificationsAvailable();
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('Notification options must be an object');
    }
    const supported = new Set(['title', 'body', 'silent']);
    const unsupportedOption = Object.keys(options).find((key) => !supported.has(key) && options[key] !== undefined);
    if (unsupportedOption) {
      throw unsupported('Notification', `option "${unsupportedOption}"`);
    }
    if (options.title !== undefined && typeof options.title !== 'string') {
      throw new TypeError('Notification title must be a string');
    }
    if (options.body !== undefined && typeof options.body !== 'string') {
      throw new TypeError('Notification body must be a string');
    }
    this.options = {
      title: options.title || electronApi().app.name,
      body: options.body || '',
      silent: options.silent === true
    };
    this.notification = null;
    this.tag = '';
    this.shown = false;
    this.closed = false;
    this.closing = false;
  }

  show() {
    ensureOperationAllowed('a Notification operation');
    if (this.shown) {
      throw unsupported('Notification', 'calling show() more than once');
    }
    ensureNotificationsAvailable();
    const { AppNotificationBuilder } = notificationRuntimeLayer.ensure();
    this.tag = `electron-winui-${process.pid}-${Date.now()}-${nextNotificationId++}`;
    let builder = AppNotificationBuilder.create()
      .addText(this.options.title)
      .addText(this.options.body)
      .addArgument('electronWinUiTag', this.tag)
      .setTag(this.tag);
    if (this.options.silent) builder = builder.muteAudio();
    this.notification = builder.buildNotification();
    notificationManagerCalls.show += 1;
    notificationManager.show(this.notification);
    lastNotificationTag = this.tag;
    this.shown = true;
    notificationsByTag.set(this.tag, this);
    setImmediate(() => this.emit('show'));
  }

  close() {
    if (!this.shown || this.closed || this.closing) return;
    if (shutdownStarted()) return;
    const notification = this.notification;
    this.closing = true;
    void trackOperation(
      null,
      undefined,
      (signal) => {
        if (
          process.env.ELECTRON_WINUI_PROVIDER_TEST_FAIL_NOTIFICATION_REMOVE_ONCE &&
          !notificationRemovalFailureInjected
        ) {
          notificationRemovalFailureInjected = true;
          throw new Error(`${PROVIDER_NAME}: injected notification removal failure`);
        }
        notificationManagerCalls.removeByTagAsync += 1;
        return notificationManager.removeByTagAsync(this.tag, signal);
      },
      'Notification removal'
    )
      .then(() => {
        this.closing = false;
        this.closed = true;
        notificationsByTag.delete(this.tag);
        this.notification = null;
        this.emit('close');
      })
      .catch((error) => {
        this.closing = false;
        if (shutdownStarted()) {
          this.closed = true;
          this.notification = null;
          return;
        }
        this.closed = false;
        this.notification = notification;
        notificationsByTag.set(this.tag, this);
        this.emit('failed', error.message);
      });
  }
}

function layerDiagnostic(layer) {
  return Object.freeze({
    state: layer.state,
    error: layer.error?.message ?? null,
    initializationStack: layer.initializationStack ?? null
  });
}

const providerDiagnostics = {};
Object.defineProperties(providerDiagnostics, {
  initializationStrategy: {
    enumerable: true,
    get() {
      const configured = configuredInitializationStrategy();
      return Object.freeze({
        strategy: initializationStrategyLocked ? initializationStrategy : configured,
        locked: initializationStrategyLocked,
        source:
          configured === 'lazy' && process.env[INITIALIZATION_STRATEGY_ENV] === undefined
            ? 'default'
            : INITIALIZATION_STRATEGY_ENV,
        inputMatchesLock: !initializationStrategyLocked || configured === initializationStrategy
      });
    }
  },
  initializedLayers: {
    enumerable: true,
    get() {
      return Object.freeze(
        [baseRuntimeLayer, xamlRuntimeLayer, pickerRuntimeLayer, notificationRuntimeLayer]
          .filter((layer) => layer.state === 'initialized')
          .map((layer) => layer.name)
      );
    }
  },
  layers: {
    enumerable: true,
    get() {
      return Object.freeze({
        base: layerDiagnostic(baseRuntimeLayer),
        xaml: layerDiagnostic(xamlRuntimeLayer),
        picker: layerDiagnostic(pickerRuntimeLayer),
        notification: layerDiagnostic(notificationRuntimeLayer)
      });
    }
  },
  loadedGeneratedModules: {
    enumerable: true,
    get() {
      return Object.freeze([...loadedGeneratedModules].sort());
    }
  },
  notificationRegistration: {
    enumerable: true,
    get() {
      return Object.freeze({
        state: notificationRegistrationState,
        registered: notificationRegistered,
        error: notificationRegistrationError?.message ?? null,
        attemptCount: notificationRegistrationAttemptCount
      });
    }
  },
  notificationManagerCalls: {
    enumerable: true,
    get() {
      return Object.freeze({ ...notificationManagerCalls });
    }
  },
  xaml: {
    enumerable: true,
    get() {
      return Object.freeze({
        state: xamlRuntimeLayer.state,
        applicationCreated: Boolean(xamlRuntimeLayer.value?.xamlApplication),
        dispatcherQueueCreated: Boolean(xamlRuntimeLayer.value?.dispatcherQueueController),
        applicationCreateCount: xamlApplicationCreateCount,
        dispatcherCreateCount: xamlDispatcherCreateCount,
        dispatcherShutdownCount: xamlDispatcherShutdownCount,
        cleanupPending: Boolean(xamlRuntimeLayer.cleanupPromise) && xamlRuntimeLayer.state === 'cleaning-up'
      });
    }
  },
  hostCount: {
    enumerable: true,
    get() {
      return hosts.size;
    }
  },
  winuiMenuBarCount: {
    enumerable: true,
    get() {
      return [...hosts.values()].filter((state) => Boolean(state.menuBar)).length;
    }
  },
  keyboardAcceleratorCount: {
    enumerable: true,
    get() {
      return [...hosts.values()].reduce((count, state) => count + (state.menuAcceleratorUnsubscribes?.length ?? 0), 0);
    }
  },
  theme: {
    enumerable: true,
    get() {
      const { nativeTheme } = electronApi();
      const highContrastIntent = nativeTheme.shouldUseHighContrastColors || hasTestHighContrastIntent();
      return Object.freeze({
        nativeHighContrast: nativeTheme.shouldUseHighContrastColors,
        testHighContrastIntent: hasTestHighContrastIntent(),
        requestedElementTheme: highContrastIntent ? 'Default' : nativeTheme.themeSource
      });
    }
  },
  expectedShutdownCancellationCount: {
    enumerable: true,
    get() {
      return expectedShutdownCancellationCount;
    }
  },
  nativeMenuRenderer: {
    enumerable: true,
    get() {
      return Object.freeze({
        ...nativeMenuDiagnostics,
        operations: Object.freeze([...nativeMenuOperations])
      });
    }
  },
  applicationMenuProjection: {
    enumerable: true,
    get() {
      return Object.freeze({
        enabled: Boolean(patchedMenuClass),
        initializationStack: null,
        ignoredElectronDefaultMenuCount: 0,
        mode: 'eager-compatible projection semantics'
      });
    }
  },
  baseBootstrapLifetime: {
    enumerable: true,
    value: 'process lifetime; the current dynwinrt API exposes no matching shutdown primitive'
  }
});
Object.freeze(providerDiagnostics);

const menuProviderInfo = {
  name: PROVIDER_NAME,
  surface: 'Menu',
  model: 'Electron Menu/MenuItem',
  renderer: 'WinUI 3 MenuBar',
  electronViewsRenderer:
    'retained by default for BrowserWindow inset; detached only through the explicit renderer-replacement contract',
  diagnostics: providerDiagnostics,
  configureWindowRendererReplacement,
  getWindowRendererReplacementState: rendererReplacementState,
  get activeHostCount() {
    return hosts.size;
  },
  get pendingWindowInitializationCount() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) return undefined;
    return pendingWindowInitializations.size;
  },
  setWindowLayoutTestOverridesForTesting(window, options = {}) {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Window layout overrides are test-only');
    }
    const scaleFactor = Number(options.scaleFactor);
    const menuHeightDip = Number(options.menuHeightDip);
    if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
      throw new RangeError('Test scaleFactor must be finite and positive');
    }
    if (!Number.isFinite(menuHeightDip) || menuHeightDip <= 0) {
      throw new RangeError('Test menuHeightDip must be finite and positive');
    }
    testWindowLayoutOverrides.set(window, {
      scaleFactor,
      menuHeightDip
    });
    const state = hosts.get(window.id);
    if (state?.menuBar) {
      state.menuBar.minHeight = menuHeightDip;
      state.measuredMenuHeightDip = 0;
      updateMeasuredMenuHeight(state);
      layoutHost(state, state.dialogActive);
    }
  },
  clearWindowLayoutTestOverridesForTesting(window) {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Window layout overrides are test-only');
    }
    testWindowLayoutOverrides.delete(window);
    const state = hosts.get(window.id);
    if (state?.menuBar) {
      state.menuBar.minHeight = 0;
      state.measuredMenuHeightDip = 0;
      updateMeasuredMenuHeight(state);
      layoutHost(state, state.dialogActive);
    }
  },
  setDisposalYieldProbeForTesting(probe) {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Disposal yield probing is test-only');
    }
    if (probe !== undefined && typeof probe !== 'function') {
      throw new TypeError('Disposal yield probe must be a function');
    }
    disposalYieldProbe = probe;
  },
  disposeForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Provider disposal is test-only');
    }
    return dispose();
  },
  getDisposalStateForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) return undefined;
    const { app, BaseWindow } = electronApi();
    return Object.freeze({
      shuttingDown,
      shutdownComplete,
      guardInstalled: BaseWindow.prototype.setMenu === providerWindowSetMenu,
      replacementContractCount: activeRendererReplacementContracts.size,
      pendingWindowInitializationCount: pendingWindowInitializations.size,
      activeHostCount: hosts.size,
      pendingHostDisposalCount: pendingHostDisposals.size,
      activeOperationCount: activeOperations.size,
      expectedShutdownCancellationCount,
      browserWindowCreatedListenerInstalled:
        Boolean(browserWindowCreatedHandler) &&
        app.listeners('browser-window-created').includes(browserWindowCreatedHandler),
      beforeQuitListenerInstalled:
        Boolean(beforeQuitHandler) && app.listeners('before-quit').includes(beforeQuitHandler),
      displayMetricsChangedListenerInstalled:
        Boolean(displayMetricsChangedHandler) &&
        electronApi().screen.listeners('display-metrics-changed').includes(displayMetricsChangedHandler),
      disposalYieldBoundaries: Object.freeze([...disposalYieldBoundaries]),
      probedDisposalYieldBoundaries: Object.freeze([...probedDisposalYieldBoundaries])
    });
  },
  getWindowStateForTesting(window) {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) return undefined;
    const state = hosts.get(window.id);
    return state
      ? {
          host: state,
          menu: state.menu,
          menuBar: state.menuBar,
          keyboardNavigation: state.keyboardNavigation ? { ...state.keyboardNavigation } : null,
          focusedHeader: state.focusedHeader,
          lastFocusEntrySucceeded: state.lastFocusEntrySucceeded,
          focusEntryCount: state.focusEntryCount,
          rendererFocusReturnCount: state.rendererFocusReturnCount
        }
      : null;
  },
  getWindowMenuDecisionForTesting(window) {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) return undefined;
    const hasEffectiveMenu = effectiveWindowMenus.has(window);
    const hasExplicitMenuDecision = explicitWindowMenuDecisions.has(window);
    return {
      hasEffectiveMenu,
      effectiveMenu: hasEffectiveMenu ? effectiveWindowMenus.get(window) : undefined,
      hasExplicitMenuDecision,
      explicitMenu: hasExplicitMenuDecision ? explicitWindowMenuDecisions.get(window) : undefined
    };
  },
  failNextWindowMenuCommitForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Window menu commit injection is test-only');
    }
    failNextWindowMenuCommit = true;
  },
  failNextApplicationMenuProjectionForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Application menu projection injection is test-only');
    }
    failNextApplicationMenuProjection = true;
  },
  failNextApplicationMenuCleanupForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Application menu cleanup injection is test-only');
    }
    failNextApplicationMenuCleanup = true;
  }
};
const dialogProviderInfo = {
  name: PROVIDER_NAME,
  surface: 'dialog',
  messageBox: 'WinUI 3 ContentDialog',
  openDialog: 'Windows App SDK FileOpenPicker/FolderPicker',
  diagnostics: providerDiagnostics,
  failNextHostSetupForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Dialog host setup injection is test-only');
    }
    failNextDialogHostSetup = true;
  },
  failNextXamlInitializationAfterApplicationForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('XAML initialization injection is test-only');
    }
    failNextXamlInitializationAfterApplication = true;
  }
};
const notificationProviderInfo = {
  name: PROVIDER_NAME,
  surface: 'Notification',
  backend: 'Windows App SDK AppNotification',
  diagnostics: providerDiagnostics,
  get registered() {
    return notificationRegistered;
  },
  get lastNotificationTag() {
    return lastNotificationTag;
  },
  get activeActivationRouteCount() {
    return notificationsByTag.size;
  },
  getNotificationHistory,
  failNextRegistrationForTesting() {
    if (!process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      throw new Error('Notification registration injection is test-only');
    }
    failNextNotificationRegistration = true;
  }
};
const trayProviderInfo = {
  name: PROVIDER_NAME,
  surface: 'Tray',
  backend: 'Electron/Win32 Shell_NotifyIcon',
  reason: 'WinUI 3 has no tray API',
  diagnostics: providerDiagnostics
};
dialogExport.windowsUiProvider = dialogProviderInfo;

function provideMenu(loadBuiltin) {
  if (patchedMenuClass) return patchedMenuClass;
  const Menu = loadBuiltin();
  patchedMenuClass = Menu;
  originalSetApplicationMenu = Menu.setApplicationMenu;
  providerSetApplicationMenu = function setProviderApplicationMenu(menu) {
    if (menu) {
      validateMenu(menu);
      projectableMenus.add(menu);
    }
    if (!electronApi().app.isReady()) {
      return originalSetApplicationMenu.call(Menu, menu);
    }
    const windows = electronApi().BaseWindow.getAllWindows();
    if (windows.length === 0 && hosts.size === 0) {
      return originalSetApplicationMenu.call(Menu, menu);
    }
    ensureRuntimeLayer(xamlRuntimeLayer);
    const previousMenu = Menu.getApplicationMenu();
    const previousWindows = new Map(
      windows.map((window) => {
        const hadEffectiveMenu = effectiveWindowMenus.has(window);
        const hadExplicitMenuDecision = explicitWindowMenuDecisions.has(window);
        return [
          window.id,
          {
            projection: captureMenuProjection(window),
            hadEffectiveMenu,
            effectiveMenu: hadEffectiveMenu ? effectiveWindowMenus.get(window) : previousMenu,
            hadExplicitMenuDecision,
            explicitMenu: hadExplicitMenuDecision ? explicitWindowMenuDecisions.get(window) : undefined,
            menuPolicy: captureElectronMenuPolicy(window)
          }
        ];
      })
    );
    const previousHostProjections = new Map(
      [...hosts.values()].map((state) => [
        state.windowId,
        {
          projection: captureMenuProjection(state.window),
          menuPolicy: captureElectronMenuPolicy(state.window)
        }
      ])
    );
    const removals = menu ? [] : [...hosts.values()].map(prepareApplicationMenuRemoval);
    applicationMenuTransaction = { menu };
    try {
      const result = originalSetApplicationMenu.call(Menu, menu);
      if (menu) {
        for (const window of windows) {
          const projection = prepareMenuProjection(window, menu);
          commitMenuProjection(window, menu, projection, previousWindows.get(window.id).menuPolicy);
          effectiveWindowMenus.set(window, menu);
          explicitWindowMenuDecisions.delete(window);
        }
        if (failNextApplicationMenuProjection) {
          failNextApplicationMenuProjection = false;
          throw new Error(`${PROVIDER_NAME}: injected application menu projection failure`);
        }
      } else {
        for (const removal of removals) {
          applyApplicationMenuRemoval(removal);
        }
        for (const window of windows) {
          effectiveWindowMenus.set(window, null);
          explicitWindowMenuDecisions.delete(window);
        }
      }
      for (const removal of removals) {
        finalizeApplicationMenuRemoval(removal);
      }
      return result;
    } catch (error) {
      applicationMenuTransaction = { menu: previousMenu };
      const rollbackErrors = [];
      try {
        originalSetApplicationMenu.call(Menu, previousMenu);
      } catch (failure) {
        rollbackErrors.push(failure);
      }
      for (const window of windows) {
        const previous = previousWindows.get(window.id);
        try {
          setNativeWindowMenu(window, previous.effectiveMenu, {
            reason: 'application-menu-rollback',
            rollback: true
          });
          restoreMenuProjection(window, previous.projection);
          if (previous.hadEffectiveMenu) {
            effectiveWindowMenus.set(window, previous.effectiveMenu);
          } else {
            effectiveWindowMenus.delete(window);
          }
          if (previous.hadExplicitMenuDecision) {
            explicitWindowMenuDecisions.set(window, previous.explicitMenu);
          } else {
            explicitWindowMenuDecisions.delete(window);
          }
        } catch (failure) {
          rollbackErrors.push(failure);
        } finally {
          try {
            restoreElectronMenuPolicy(window, previous.menuPolicy);
          } catch (failure) {
            rollbackErrors.push(failure);
          }
        }
      }
      for (const removal of removals) {
        if (!previousWindows.has(removal.state.windowId)) {
          const previous = previousHostProjections.get(removal.state.windowId);
          try {
            restoreMenuProjection(removal.state.window, previous.projection);
          } catch (failure) {
            rollbackErrors.push(failure);
          } finally {
            try {
              restoreElectronMenuPolicy(removal.state.window, previous.menuPolicy);
            } catch (failure) {
              rollbackErrors.push(failure);
            }
          }
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `${PROVIDER_NAME}: menu projection failed and rollback failed`
        );
      }
      throw error;
    } finally {
      applicationMenuTransaction = undefined;
    }
  };
  Menu.setApplicationMenu = providerSetApplicationMenu;
  Object.defineProperty(Menu, 'windowsUiProvider', {
    configurable: true,
    value: menuProviderInfo
  });
  queueMicrotask(() => {
    installElectronHooks();
  });
  return Menu;
}

function provideTray(loadBuiltin) {
  const Tray = loadBuiltin();
  return new Proxy(Tray, {
    get(target, property, receiver) {
      if (property === 'windowsUiProvider') return trayProviderInfo;
      return Reflect.get(target, property, receiver);
    }
  });
}

function finalizeElectronHookTeardown(errors) {
  const { BaseWindow } = electronApi();
  for (const replacement of [...activeRendererReplacementContracts]) {
    collectDisposalError(errors, () => disposeRendererReplacementContract(replacement));
  }
  for (const [count, description] of [
    [pendingWindowInitializations.size, 'pending window initializations'],
    [hosts.size, 'active hosts'],
    [pendingHostDisposals.size, 'pending host disposals'],
    [activeOperations.size, 'active operations'],
    [activeRendererReplacementContracts.size, 'renderer-replacement contracts']
  ]) {
    if (count !== 0) {
      errors.push(new Error(`${PROVIDER_NAME}: ${description} remained during final teardown`));
    }
  }
  applicationMenuTransaction = undefined;
  disposalYieldProbe = undefined;
  browserWindowCreatedHandler = undefined;
  beforeQuitHandler = undefined;
  displayMetricsChangedHandler = undefined;
  electronHooksInstalled = false;
  if (
    patchedMenuClass &&
    originalSetApplicationMenu &&
    patchedMenuClass.setApplicationMenu === providerSetApplicationMenu
  ) {
    patchedMenuClass.setApplicationMenu = originalSetApplicationMenu;
  }
  shutdownComplete = true;
  if (originalWindowSetMenu && BaseWindow.prototype.setMenu === providerWindowSetMenu) {
    BaseWindow.prototype.setMenu = originalWindowSetMenu;
  }
}

async function dispose() {
  if (shutdownComplete) return;
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  disposalYieldBoundaries.length = 0;
  probedDisposalYieldBoundaries.length = 0;
  const errors = [];
  const canceledWindowInitializations = collectDisposalError(errors, cancelPendingWindowInitializations) ?? [];
  for (const operation of activeOperations) {
    operation.providerShutdownAbort = true;
    collectDisposalError(errors, () => operation.controller.abort());
  }

  shutdownPromise = (async () => {
    if (process.env.ELECTRON_WINUI_PROVIDER_TEST) {
      await settleDisposalBoundary(
        errors,
        'shutdown-operation-rejection',
        trackOperation(null, undefined, async () => undefined, 'the shutdown rejection probe').then(
          () => {
            throw new Error(`${PROVIDER_NAME}: shutdown operation rejection probe unexpectedly ran`);
          },
          (error) => {
            const expected = shutdownOperationError('the shutdown rejection probe').message;
            if (error.message !== expected) {
              throw new Error(
                `${PROVIDER_NAME}: shutdown rejection probe returned "${error.message}", expected "${expected}"`
              );
            }
          }
        )
      );
    }
    await settleDisposalBoundary(
      errors,
      'pending-window-initializations',
      new Promise((resolve) => setImmediate(resolve))
    );
    if (process.env.ELECTRON_WINUI_PROVIDER_TEST_QUEUED_SHUTDOWN) {
      if (canceledWindowInitializations.length === 0) {
        errors.push(new Error(`${PROVIDER_NAME}: queued shutdown probe had no pending initialization`));
      }
      if (canceledWindowInitializations.some((window) => hosts.has(window.id)) || displayMetricsChangedHandler) {
        errors.push(new Error(`${PROVIDER_NAME}: queued window initialization mutated provider state during shutdown`));
      }
    }

    const { app } = electronApi();
    collectDisposalError(errors, () => {
      if (browserWindowCreatedHandler) {
        app.removeListener('browser-window-created', browserWindowCreatedHandler);
      }
    });
    collectDisposalError(errors, () => {
      if (beforeQuitHandler) {
        app.removeListener('before-quit', beforeQuitHandler);
      }
    });
    collectDisposalError(errors, () => {
      if (displayMetricsChangedHandler) {
        electronApi().screen.removeListener('display-metrics-changed', displayMetricsChangedHandler);
      }
    });

    for (const state of [...hosts.values()]) {
      collectDisposalError(errors, () => disposeHostState(state));
    }
    const hostResults = await settleDisposalBoundary(
      errors,
      'host-disposals',
      Promise.allSettled([...pendingHostDisposals])
    );
    for (const result of hostResults ?? []) {
      if (result.status === 'rejected') errors.push(result.reason);
    }

    const operations = [...activeOperations];
    const operationResults = await settleDisposalBoundary(
      errors,
      'active-operations',
      Promise.allSettled(operations.map((operation) => operation.promise))
    );
    collectOperationResults(errors, operations, operationResults ?? []);

    if (notificationRegistered) {
      collectDisposalError(errors, () => {
        try {
          if (notificationActivationUnsubscribe) {
            notificationManagerCalls.activationUnsubscribe += 1;
            notificationActivationUnsubscribe();
          }
        } finally {
          notificationActivationUnsubscribe = undefined;
        }
      });
      collectDisposalError(errors, () => {
        try {
          notificationManagerCalls.unregister += 1;
          notificationManager.unregister();
        } finally {
          notificationRegistered = false;
          notificationRegistrationState = 'disposed';
        }
      });
    }
    notificationsByTag.clear();
    if (notificationRuntimeLayer.state === 'initialized') {
      notificationRetained.length = 0;
      notificationRuntimeLayer.state = 'disposed';
    }
    if (xamlRuntimeLayer.cleanupPromise) {
      await settleDisposalBoundary(errors, 'xaml-initialization-cleanup', xamlRuntimeLayer.cleanupPromise);
    }
    if (xamlRuntimeLayer.state === 'initialized') {
      let dispatcherShutdown;
      const priorErrorCount = errors.length;
      collectDisposalError(errors, () => {
        dispatcherShutdown = xamlRuntimeLayer.value.dispatcherQueueController.shutdownQueueAsync();
      });
      if (dispatcherShutdown) {
        await settleDisposalBoundary(errors, 'xaml-dispatcher-shutdown', dispatcherShutdown);
      }
      if (errors.length === priorErrorCount) {
        xamlDispatcherShutdownCount += 1;
      }
      xamlRetained.length = 0;
      xamlRuntimeLayer.state = 'disposed';
    }
    for (const layer of [baseRuntimeLayer, xamlRuntimeLayer, pickerRuntimeLayer, notificationRuntimeLayer]) {
      layer.value = undefined;
      layer.state = 'disposed';
    }

    finalizeElectronHookTeardown(errors);
    if (errors.length > 0) {
      throw new AggregateError(errors, `${PROVIDER_NAME}: provider disposal failed`);
    }
  })();
  return shutdownPromise;
}

module.exports = {
  apiVersion: 1,
  supportedElectronMajors: [45],
  diagnostics: providerDiagnostics,
  getExport(name, loadBuiltin) {
    ensureOperationAllowed(`provider export "${name}"`);
    switch (name) {
      case 'Menu':
        return provideMenu(loadBuiltin);
      case 'dialog':
        return dialogExport;
      case 'Notification':
        return WinAppSdkNotification;
      case 'Tray':
        return provideTray(loadBuiltin);
      default:
        return undefined;
    }
  },
  dispose
};
