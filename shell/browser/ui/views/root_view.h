// Copyright (c) 2018 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_VIEWS_ROOT_VIEW_H_
#define ELECTRON_SHELL_BROWSER_UI_VIEWS_ROOT_VIEW_H_

#include <memory>

#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "electron/buildflags/buildflags.h"
#include "shell/browser/ui/accelerator_util.h"
#include "ui/views/view.h"
#include "ui/views/view_tracker.h"

namespace input {
struct NativeWebKeyboardEvent;
}

namespace views {
class BoxLayout;
}

namespace electron {

class ElectronMenuModel;
#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
class MenuBar;
#endif
class NativeWindow;

class RootView : public views::View {
 public:
  explicit RootView(NativeWindow* window);
  ~RootView() override;

  // disable copy
  RootView(const RootView&) = delete;
  RootView& operator=(const RootView&) = delete;

#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
  void SetMenu(ElectronMenuModel* menu_model);
  bool HasMenu() const;
  int GetMenuBarHeight() const;
  void SetAutoHideMenuBar(bool auto_hide);
  bool is_menu_bar_auto_hide() const { return menu_bar_autohide_; }
  void SetMenuBarVisibility(bool visible);
  bool is_menu_bar_visible() const { return menu_bar_visible_; }
  void HandleKeyEvent(const input::NativeWebKeyboardEvent& event);
  void ResetAltState();
#endif
  void CaptureFocusForExternalMenu();
  void RestoreFocus();
  // Register/Unregister accelerators supported by the menu model.
  void RegisterAcceleratorsWithFocusManager(ElectronMenuModel* menu_model);
  void UnregisterAcceleratorsWithFocusManager();
  void SetExternalTopInset(int inset);
  int external_top_inset() const { return external_top_inset_; }

  int views_menu_bar_construction_count_for_testing() const {
#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
    return views_menu_bar_construction_count_;
#else
    return 0;
#endif
  }
  int views_menu_bar_attachment_count_for_testing() const {
#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
    return views_menu_bar_attachment_count_;
#else
    return 0;
#endif
  }
  int views_native_menu_attachment_count_for_testing() const {
#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
    return views_native_menu_attachment_count_;
#else
    return 0;
#endif
  }
#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
  bool is_views_menu_bar_attached_for_testing() const;
  int views_submenu_button_count_for_testing() const;
#else
  bool is_views_menu_bar_attached_for_testing() const { return false; }
  int views_submenu_button_count_for_testing() const { return 0; }
#endif

  views::View* GetMainView() { return &main_view_.get(); }

  // views::View:
  gfx::Size GetMinimumSize() const override;
  gfx::Size GetMaximumSize() const override;
  bool AcceleratorPressed(const ui::Accelerator& accelerator) override;

 private:
  // Parent window, weak ref.
  const raw_ref<NativeWindow> window_;

  raw_ptr<views::BoxLayout> layout_ = nullptr;

#if BUILDFLAG(ENABLE_ELECTRON_VIEWS_APPLICATION_MENU)
  // Electron Views application menu.
  std::unique_ptr<MenuBar> menu_bar_;
  bool menu_bar_autohide_ = false;
  bool menu_bar_visible_ = false;
  bool menu_bar_alt_pressed_ = false;
  int views_menu_bar_construction_count_ = 0;
  int views_menu_bar_attachment_count_ = 0;
  int views_native_menu_attachment_count_ = 0;
#endif
  int external_top_inset_ = 0;

  // Main view area.
  const raw_ref<views::View> main_view_;

  // Map from accelerator to menu item's command id.
  accelerator_util::AcceleratorTable accelerator_table_;

  views::ViewTracker last_focused_view_tracker_;
};

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_UI_VIEWS_ROOT_VIEW_H_
