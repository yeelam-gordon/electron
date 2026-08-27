# WinUI menu branch review map

This repository split is organized around three branch roles:

| Branch | Head | Role | Owned roots |
| --- | --- | --- | --- |
| `yeelam/dynwinrt-winui-menu-provider` | `ff486b47fe` | dynwinrt provider-only implementation | `lib/browser/**`, `docs/tutorial/windows-ui-provider.md`, provider demo scripts |
| `yeelam/native-cpp-winui-menu` | `b51e744a40` | strict native C++/WinUI implementation | `shell/browser/**`, `build/**`, `buildflags/**`, Chromium patch files |
| `yeelam/winui-menu-combined` | see branch tip | merged prototype plus comparison launcher | both branch roots plus `script/windows-menu-comparison/{comparison-app,shared,unified-launcher,Assets}` |

## Compare links

- `main...yeelam/dynwinrt-winui-menu-provider`
- `main...yeelam/native-cpp-winui-menu`
- `yeelam/dynwinrt-winui-menu-provider...yeelam/winui-menu-combined`
- `yeelam/native-cpp-winui-menu...yeelam/winui-menu-combined`

## Expected cleanup differences

The split branches are intentionally narrower than the preserved combined prototype:

1. The dynwinrt branch keeps the provider hook, docs, smoke test, and provider demo, but excludes the native renderer/build stack and the Chromium pretranslate patch.
2. The native branch keeps the build flags, renderer/model, Chromium patch, and native spec, but excludes the provider loader, provider example, and provider-only smoke test.
3. The combined branch keeps both implementations and adds the source-only three-mode comparison launcher/tooling from `f908cfe066`. The comparison launcher is intentionally not part of the split branches.

## Reproducibility notes

- The combined branch is a merge of the two split branches and then the preserved comparison-tooling commit.
- The ownership manifest is machine-readable at `script/windows-menu-comparison/ownership-manifest.json`.
- Generated wrappers, `node_modules`, Electron binaries, and Windows SDK metadata remain intentionally untracked.
