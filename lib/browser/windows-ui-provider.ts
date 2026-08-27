const runtimeRequire = typeof __non_webpack_require__ === 'function' ? __non_webpack_require__ : require;
const { createRequire } = runtimeRequire('module') as typeof import('module');
const path = runtimeRequire('path') as typeof import('path');

type WindowsUiExportName = 'Menu' | 'dialog' | 'Notification' | 'Tray';

interface WindowsUiProviderConfig {
  provider: string;
  apiVersion?: number;
  fallback?: 'builtin' | 'error';
  surfaces?: WindowsUiExportName[];
}

interface WindowsUiProvider {
  apiVersion: number;
  supportedElectronMajors?: number[];
  exports?: Partial<Record<WindowsUiExportName, unknown>>;
  getExport?: (name: WindowsUiExportName, builtinLoader: () => unknown) => unknown;
  dispose?: () => void;
}

let provider: WindowsUiProvider | null = null;
let config: WindowsUiProviderConfig | null = null;
const resolvedExports = new Map<WindowsUiExportName, unknown>();

export function initializeWindowsUiProvider(packagePath: string, packageJson: any) {
  if (process.platform !== 'win32') return;

  const candidate = packageJson?.electron?.windowsUi as WindowsUiProviderConfig | undefined;
  if (!candidate) return;
  if (typeof candidate.provider !== 'string' || candidate.provider.length === 0) {
    throw new Error('electron.windowsUi.provider must be a non-empty package name');
  }

  const expectedVersion = candidate.apiVersion ?? 1;
  if (expectedVersion !== 1) {
    throw new Error(`Unsupported electron.windowsUi.apiVersion: ${expectedVersion}`);
  }
  if (candidate.fallback !== undefined && candidate.fallback !== 'builtin' && candidate.fallback !== 'error') {
    throw new Error('electron.windowsUi.fallback must be "builtin" or "error"');
  }
  if (
    candidate.surfaces !== undefined &&
    (!Array.isArray(candidate.surfaces) ||
      candidate.surfaces.some((surface) => !['Menu', 'dialog', 'Notification', 'Tray'].includes(surface)))
  ) {
    throw new Error('electron.windowsUi.surfaces contains an unsupported surface');
  }

  config = candidate;
  resolvedExports.clear();
  try {
    const requireFromApp = createRequire(path.join(packagePath, 'package.json'));
    const loaded = requireFromApp(candidate.provider);
    provider = loaded?.default ?? loaded;
    if (
      !provider ||
      provider.apiVersion !== expectedVersion ||
      (provider.exports !== undefined && (provider.exports === null || typeof provider.exports !== 'object')) ||
      (provider.getExport !== undefined && typeof provider.getExport !== 'function') ||
      (provider.exports === undefined && provider.getExport === undefined) ||
      (provider.supportedElectronMajors !== undefined &&
        (!Array.isArray(provider.supportedElectronMajors) ||
          provider.supportedElectronMajors.some((major) => !Number.isInteger(major) || major <= 0))) ||
      (provider.dispose !== undefined && typeof provider.dispose !== 'function')
    ) {
      throw new Error(`${candidate.provider} does not implement Windows UI provider API version ${expectedVersion}`);
    }
    const electronMajor = Number.parseInt(process.versions.electron, 10);
    if (provider.supportedElectronMajors && !provider.supportedElectronMajors.includes(electronMajor)) {
      throw new Error(`${candidate.provider} does not support Electron major ${electronMajor}`);
    }
  } catch (error) {
    const rejectedProvider = provider;
    provider = null;
    if (typeof rejectedProvider?.dispose === 'function') {
      try {
        rejectedProvider.dispose();
      } catch (disposeError) {
        console.warn(`Unable to dispose rejected Windows UI provider ${candidate.provider}`, disposeError);
      }
    }
    if (candidate.fallback === 'error') throw error;
    console.warn(`Unable to load Windows UI provider ${candidate.provider}; using Electron built-ins`, error);
  }
}

export function loadWindowsUiProviderExport<T>(name: WindowsUiExportName, builtinLoader: () => T): T {
  if (process.platform !== 'win32' || !provider || !config) return builtinLoader();
  if (config.surfaces && !config.surfaces.includes(name)) return builtinLoader();
  if (resolvedExports.has(name)) return resolvedExports.get(name) as T;

  const publicBuiltinLoader = () => {
    const builtin: any = builtinLoader();
    return builtin?.__esModule && builtin.default ? builtin.default : builtin;
  };
  const replacement = provider.getExport ? provider.getExport(name, publicBuiltinLoader) : provider.exports?.[name];
  if (replacement !== undefined) {
    resolvedExports.set(name, replacement);
    return replacement as T;
  }
  if (config.fallback === 'error') {
    throw new Error(`Windows UI provider ${config.provider} does not implement ${name}`);
  }
  return builtinLoader();
}

export function disposeWindowsUiProvider() {
  try {
    provider?.dispose?.();
  } catch (error) {
    console.error('Unable to dispose Windows UI provider', error);
  } finally {
    provider = null;
    config = null;
    resolvedExports.clear();
  }
}
