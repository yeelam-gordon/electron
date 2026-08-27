// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_RENDERER_WINUI_H_
#define ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_RENDERER_WINUI_H_

#include <memory>
#include <string>

namespace electron {

class NativeWindowViews;
class RootView;
class WindowsApplicationMenuRenderer;

std::unique_ptr<WindowsApplicationMenuRenderer>
CreateNativeCppWinUiApplicationMenuRenderer(NativeWindowViews* window,
                                            RootView* root_view,
                                            std::string* error) noexcept;

void ShutdownNativeCppWinUiApplicationMenuRuntime() noexcept;

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_RENDERER_WINUI_H_
