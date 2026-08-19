// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_MODEL_H_
#define ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_MODEL_H_

#include <cstdint>
#include <string>

namespace ui {
class MenuModel;
}

namespace electron {

struct WindowsApplicationMenuLabel {
  std::u16string text;
  char16_t access_key = 0;
};

struct WindowsApplicationMenuLayout {
  double scale = 1.0;
  int menu_height_pixels = 0;
};

WindowsApplicationMenuLabel ParseWindowsApplicationMenuLabel(
    const std::u16string& label);

bool WindowsApplicationMenuAccessKeysEqual(char16_t left, char16_t right);

WindowsApplicationMenuLayout ComputeWindowsApplicationMenuLayout(
    int menu_height_dip,
    uint32_t dpi);

bool ValidateWindowsApplicationMenuModel(const ui::MenuModel& model,
                                         std::string* error);

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_UI_WIN_WINDOWS_APPLICATION_MENU_MODEL_H_
