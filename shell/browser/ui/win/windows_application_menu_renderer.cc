// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/win/windows_application_menu_renderer.h"

#include "base/memory/raw_ptr.h"
#include "shell/browser/ui/views/root_view.h"

namespace electron {

namespace {

class ViewsWindowsApplicationMenuRenderer final
    : public WindowsApplicationMenuRenderer {
 public:
  explicit ViewsWindowsApplicationMenuRenderer(RootView* root_view)
      : root_view_(root_view) {}

  bool SetMenu(ElectronMenuModel* menu_model, std::string*) override {
    root_view_->SetExternalTopInset(0);
    root_view_->SetMenu(menu_model);
    menu_model_ = menu_model;
    return true;
  }

  bool IsMenuModel(const ElectronMenuModel* menu_model) const override {
    return menu_model_ == menu_model;
  }
  bool HasMenu() const override { return root_view_->HasMenu(); }
  int GetMenuHeight() const override { return root_view_->GetMenuBarHeight(); }
  void SetAutoHide(bool auto_hide) override {
    root_view_->SetAutoHideMenuBar(auto_hide);
  }
  bool IsAutoHide() const override {
    return root_view_->is_menu_bar_auto_hide();
  }
  void SetVisible(bool visible) override {
    root_view_->SetMenuBarVisibility(visible);
  }
  bool IsVisible() const override { return root_view_->is_menu_bar_visible(); }
  void HandleKeyEvent(const input::NativeWebKeyboardEvent& event) override {
    root_view_->HandleKeyEvent(event);
  }
  void ResetAltState() override { root_view_->ResetAltState(); }
  void OnWindowBoundsChanged() override {}
  void OnWindowDestroying() override {}

  WindowsApplicationMenuDiagnostics GetDiagnostics() const override {
    WindowsApplicationMenuDiagnostics diagnostics;
    diagnostics.native_renderer_requested = false;
    diagnostics.native_renderer_compiled = false;
    diagnostics.views_application_menu_compiled = true;
    diagnostics.build_identity = "builtin-views-only";
    diagnostics.renderer = "chromium-views";
    diagnostics.menu_visible = IsVisible();
    diagnostics.menu_auto_hide = IsAutoHide();
    diagnostics.views_menu_bar_attached =
        root_view_->is_views_menu_bar_attached_for_testing();
    diagnostics.views_menu_bar_construction_count =
        root_view_->views_menu_bar_construction_count_for_testing();
    diagnostics.views_menu_bar_attachment_count =
        root_view_->views_menu_bar_attachment_count_for_testing();
    diagnostics.views_native_menu_attachment_count =
        root_view_->views_native_menu_attachment_count_for_testing();
    diagnostics.views_submenu_button_count =
        root_view_->views_submenu_button_count_for_testing();
    diagnostics.menu_height_dip = GetMenuHeight();
    diagnostics.root_content_inset_dip = root_view_->GetMainView()->y();
    diagnostics.content_bounds_dip = root_view_->GetMainView()->bounds();
    return diagnostics;
  }

 private:
  raw_ptr<RootView> root_view_;
  raw_ptr<ElectronMenuModel> menu_model_ = nullptr;
};

}  // namespace

std::unique_ptr<WindowsApplicationMenuRenderer>
CreateWindowsApplicationMenuRenderer(NativeWindowViews*, RootView* root_view) {
  return std::make_unique<ViewsWindowsApplicationMenuRenderer>(root_view);
}

void ShutdownNativeCppWinUiMenuRuntime() {}

}  // namespace electron
