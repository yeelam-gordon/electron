// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_RENDERER_H_
#define ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_RENDERER_H_

#include <cstdint>
#include <memory>
#include <string>

#include "ui/gfx/geometry/rect.h"

namespace input {
struct NativeWebKeyboardEvent;
}

namespace electron {

class ElectronMenuModel;
class NativeWindowViews;
class RootView;

struct WindowsApplicationMenuDiagnostics {
  bool native_renderer_requested = false;
  bool native_renderer_compiled = false;
  bool native_renderer_active = false;
  bool runtime_initialized = false;
  bool xaml_initialized = false;
  bool dispatcher_queue_available = false;
  bool xaml_metadata_provider_installed = false;
  bool xaml_manager_initialized = false;
  bool xaml_controls_resources_installed = false;
  bool xaml_root_available = false;
  bool menu_is_loaded = false;
  bool container_window_visible = false;
  bool xaml_host_window_visible = false;
  bool menu_popup_observed = false;
  bool menu_visible = false;
  bool menu_auto_hide = false;
  bool views_application_menu_compiled = false;
  bool views_menu_bar_attached = false;
  int views_menu_bar_construction_count = 0;
  int views_menu_bar_attachment_count = 0;
  int views_native_menu_attachment_count = 0;
  int views_submenu_button_count = 0;
  int winui_menu_bar_count = 0;
  int top_level_header_count = 0;
  int visible_top_level_header_count = 0;
  int menu_height_dip = 0;
  int menu_height_pixels = 0;
  int root_content_inset_dip = 0;
  int runtime_initialization_count = 0;
  int xaml_application_count = 0;
  int dispatcher_queue_count = 0;
  int application_resource_dictionary_count = 0;
  int active_host_count = 0;
  uint32_t runtime_thread_id = 0;
  uint32_t window_thread_id = 0;
  double xaml_rasterization_scale = 0;
  double menu_actual_height_dip = 0;
  double menu_desired_height_dip = 0;
  std::string build_identity;
  std::string renderer;
  std::string apartment_type;
  std::string menu_height_source;
  std::string last_error;
  gfx::Rect host_bounds_pixels;
  gfx::Rect content_bounds_dip;
};

class WindowsApplicationMenuRenderer {
 public:
  virtual ~WindowsApplicationMenuRenderer() = default;

  virtual bool SetMenu(ElectronMenuModel* menu_model, std::string* error) = 0;
  virtual bool IsMenuModel(const ElectronMenuModel* menu_model) const = 0;
  virtual bool HasMenu() const = 0;
  virtual int GetMenuHeight() const = 0;
  virtual void SetAutoHide(bool auto_hide) = 0;
  virtual bool IsAutoHide() const = 0;
  virtual void SetVisible(bool visible) = 0;
  virtual bool IsVisible() const = 0;
  virtual void HandleKeyEvent(const input::NativeWebKeyboardEvent& event) = 0;
  virtual void ResetAltState() = 0;
  virtual void OnWindowBoundsChanged() = 0;
  virtual void OnWindowDestroying() = 0;
  virtual WindowsApplicationMenuDiagnostics GetDiagnostics() const = 0;
};

std::unique_ptr<WindowsApplicationMenuRenderer>
CreateWindowsApplicationMenuRenderer(NativeWindowViews* window,
                                     RootView* root_view);

void ShutdownNativeCppWinUiMenuRuntime();

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_RENDERER_H_
