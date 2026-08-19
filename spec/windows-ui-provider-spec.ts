import { expect } from 'chai';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  disposeWindowsUiProvider,
  initializeWindowsUiProvider,
  loadWindowsUiProviderExport
} from '../lib/browser/windows-ui-provider';

const ifdescribe = process.platform === 'win32' ? describe : describe.skip;

ifdescribe('Windows UI provider registry', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'electron-windows-ui-provider-'));
    await fs.promises.writeFile(path.join(tempDir, 'package.json'), '{}');
  });

  afterEach(async () => {
    disposeWindowsUiProvider();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('loads configured exports relative to the application package', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      'module.exports = { apiVersion: 1, exports: { dialog: { provider: true } } };'
    );
    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          apiVersion: 1,
          fallback: 'error',
          surfaces: ['dialog']
        }
      }
    });

    const replacement = loadWindowsUiProviderExport('dialog', () => ({ provider: false }));
    expect(replacement).to.deep.equal({ provider: true });
  });

  it('uses the built-in export for an unselected surface', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      'module.exports = { apiVersion: 1, exports: { dialog: { provider: true } } };'
    );
    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          surfaces: ['dialog']
        }
      }
    });

    const builtin = { builtin: true };
    expect(loadWindowsUiProviderExport('Tray', () => builtin)).to.equal(builtin);
  });

  it('allows a provider to wrap an Electron built-in lazily', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      `module.exports = {
        apiVersion: 1,
        getExport(name, loadBuiltin) {
          const builtin = loadBuiltin();
          return name === 'dialog' ? { ...builtin, provider: true } : builtin;
        }
      };`
    );
    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          surfaces: ['dialog']
        }
      }
    });

    const replacement = loadWindowsUiProviderExport('dialog', () => ({ builtin: true }));
    expect(replacement).to.deep.equal({ builtin: true, provider: true });
  });

  it('fails closed when an explicitly required surface is missing', async () => {
    await fs.promises.writeFile(path.join(tempDir, 'provider.cjs'), 'module.exports = { apiVersion: 1, exports: {} };');
    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          fallback: 'error',
          surfaces: ['Menu']
        }
      }
    });

    expect(() => loadWindowsUiProviderExport('Menu', () => 'builtin')).to.throw('does not implement Menu');
  });

  it('rejects malformed provider exports', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      'module.exports = { apiVersion: 1, exports: null };'
    );

    expect(() =>
      initializeWindowsUiProvider(tempDir, {
        electron: {
          windowsUi: {
            provider: './provider.cjs',
            fallback: 'error'
          }
        }
      })
    ).to.throw('does not implement Windows UI provider API');
  });

  it('rejects an incompatible Electron version range', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      'module.exports = { apiVersion: 1, supportedElectronMajors: [1], exports: { dialog: {} } };'
    );

    expect(() =>
      initializeWindowsUiProvider(tempDir, {
        electron: {
          windowsUi: {
            provider: './provider.cjs',
            fallback: 'error'
          }
        }
      })
    ).to.throw(`does not support Electron major ${Number.parseInt(process.versions.electron, 10)}`);
  });

  it('disposes a rejected provider before using built-in fallback', async () => {
    delete process.env.ELECTRON_TEST_PROVIDER_DISPOSED;
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      `module.exports = {
        apiVersion: 1,
        supportedElectronMajors: [1],
        exports: { dialog: {} },
        dispose() { process.env.ELECTRON_TEST_PROVIDER_DISPOSED = '1'; }
      };`
    );

    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          fallback: 'builtin'
        }
      }
    });
    expect(process.env.ELECTRON_TEST_PROVIDER_DISPOSED).to.equal('1');
    delete process.env.ELECTRON_TEST_PROVIDER_DISPOSED;
  });

  it('caches provider export identity', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      `let calls = 0;
       module.exports = {
         apiVersion: 1,
         getExport() { calls += 1; return { calls }; }
       };`
    );
    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          surfaces: ['dialog']
        }
      }
    });

    const first = loadWindowsUiProviderExport('dialog', () => ({}));
    const second = loadWindowsUiProviderExport('dialog', () => ({}));
    expect(second).to.equal(first);
    expect(first).to.deep.equal({ calls: 1 });
  });

  for (const surface of ['Notification', 'Tray'] as const) {
    it(`passes the public default export when wrapping ${surface}`, async () => {
      await fs.promises.writeFile(
        path.join(tempDir, 'provider.cjs'),
        `module.exports = {
          apiVersion: 1,
          getExport(name, loadBuiltin) { return loadBuiltin(); }
        };`
      );
      initializeWindowsUiProvider(tempDir, {
        electron: {
          windowsUi: {
            provider: './provider.cjs',
            surfaces: [surface]
          }
        }
      });

      class Builtin {}
      const replacement = loadWindowsUiProviderExport(
        surface,
        () =>
          ({
            __esModule: true,
            default: Builtin
          }) as any
      );
      expect(replacement).to.equal(Builtin);
    });
  }

  it('does not let provider disposal errors escape Electron lifecycle', async () => {
    await fs.promises.writeFile(
      path.join(tempDir, 'provider.cjs'),
      `module.exports = {
        apiVersion: 1,
        exports: { dialog: {} },
        dispose() { throw new Error('dispose failure'); }
      };`
    );
    initializeWindowsUiProvider(tempDir, {
      electron: {
        windowsUi: {
          provider: './provider.cjs',
          surfaces: ['dialog']
        }
      }
    });

    expect(() => disposeWindowsUiProvider()).not.to.throw();
  });
});
