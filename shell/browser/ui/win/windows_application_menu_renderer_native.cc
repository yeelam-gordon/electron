// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/win/windows_application_menu_renderer.h"

#include <utility>

#include "base/memory/raw_ptr.h"
#include "shell/browser/ui/views/root_view.h"
#include "shell/browser/ui/win/windows_application_menu_renderer_winui.h"

namespace electron {

namespace {

class UnavailableWindowsApplicationMenuRenderer final
    : public WindowsApplicationMenuRenderer {
 public:
  UnavailableWindowsApplicationMenuRenderer(RootView* root_view,
                                            std::string error)
      : root_view_(root_view), error_(std::move(error)) {}

  bool SetMenu(ElectronMenuModel* menu_model, std::string* error) override {
    if (destroyed_) {
      *error = "Native C++ WinUI application menu host is already destroyed";
      return false;
    }
    if (!menu_model) {
      root_view_->UnregisterAcceleratorsWithFocusManager();
      root_view_->SetExternalTopInset(0);
      return true;
    }
    *error = error_;
    return false;
  }

  bool IsMenuModel(const ElectronMenuModel* menu_model) const override {
    return menu_model == nullptr && !destroyed_;
  }
  bool HasMenu() const override { return false; }
  int GetMenuHeight() const override { return 0; }
  void SetAutoHide(bool auto_hide) override { auto_hide_ = auto_hide; }
  bool IsAutoHide() const override { return auto_hide_; }
  void SetVisible(bool visible) override { visible_ = visible; }
  bool IsVisible() const override { return visible_; }
  void HandleKeyEvent(const input::NativeWebKeyboardEvent&) override {}
  void ResetAltState() override {}
  void OnWindowBoundsChanged() override {}
  void OnWindowDestroying() override { destroyed_ = true; }

  WindowsApplicationMenuDiagnostics GetDiagnostics() const override {
    WindowsApplicationMenuDiagnostics diagnostics;
    diagnostics.native_renderer_requested = true;
    diagnostics.native_renderer_compiled = true;
    diagnostics.views_application_menu_compiled = false;
    diagnostics.build_identity = "native-cpp-winui-only";
    diagnostics.renderer = "native-cpp-winui-unavailable";
    diagnostics.menu_auto_hide = auto_hide_;
    diagnostics.menu_visible = visible_;
    diagnostics.last_error = error_;
    diagnostics.root_content_inset_dip = root_view_->GetMainView()->y();
    diagnostics.content_bounds_dip = root_view_->GetMainView()->bounds();
    return diagnostics;
  }

 private:
  raw_ptr<RootView> root_view_;
  std::string error_;
  bool auto_hide_ = false;
  bool visible_ = false;
  bool destroyed_ = false;
};

}  // namespace

std::unique_ptr<WindowsApplicationMenuRenderer>
CreateWindowsApplicationMenuRenderer(NativeWindowViews* window,
                                     RootView* root_view) {
  std::string error;
  auto renderer =
      CreateNativeCppWinUiApplicationMenuRenderer(window, root_view, &error);
  if (renderer)
    return renderer;
  return std::make_unique<UnavailableWindowsApplicationMenuRenderer>(
      root_view, std::move(error));
}

void ShutdownNativeCppWinUiMenuRuntime() {
  ShutdownNativeCppWinUiApplicationMenuRuntime();
}

}  // namespace electron
