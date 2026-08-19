// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/win/windows_application_menu_model.h"

#include <algorithm>
#include <cmath>

#include "base/i18n/case_conversion.h"
#include "base/strings/stringprintf.h"
#include "ui/base/models/image_model.h"
#include "ui/base/models/menu_model.h"

namespace electron {

WindowsApplicationMenuLabel ParseWindowsApplicationMenuLabel(
    const std::u16string& label) {
  WindowsApplicationMenuLabel result;
  result.text.reserve(label.size());

  for (size_t i = 0; i < label.size(); ++i) {
    if (label[i] != u'&') {
      result.text.push_back(label[i]);
      continue;
    }

    if (i + 1 == label.size()) {
      result.text.push_back(u'&');
      continue;
    }

    if (label[i + 1] == u'&') {
      result.text.push_back(u'&');
      ++i;
      continue;
    }

    if (result.access_key == 0)
      result.access_key = label[i + 1];
  }

  return result;
}

bool WindowsApplicationMenuAccessKeysEqual(char16_t left, char16_t right) {
  if (!left || !right)
    return false;
  return base::i18n::FoldCase(std::u16string(1, left)) ==
         base::i18n::FoldCase(std::u16string(1, right));
}

WindowsApplicationMenuLayout ComputeWindowsApplicationMenuLayout(
    int menu_height_dip,
    uint32_t dpi) {
  WindowsApplicationMenuLayout result;
  result.scale = (dpi == 0 ? 96u : dpi) / 96.0;
  if (menu_height_dip > 0) {
    result.menu_height_pixels = std::max(
        1, static_cast<int>(std::lround(menu_height_dip * result.scale)));
  }
  return result;
}

bool ValidateWindowsApplicationMenuModel(const ui::MenuModel& model,
                                         std::string* error) {
  for (size_t top_index = 0; top_index < model.GetItemCount(); ++top_index) {
    if (model.GetTypeAt(top_index) != ui::MenuModel::TYPE_SUBMENU) {
      *error = base::StringPrintf(
          "Native C++ WinUI application menus require each top-level item to "
          "be a submenu header; unsupported type at index %zu",
          top_index);
      return false;
    }

    if (!model.GetIconAt(top_index).IsEmpty()) {
      *error = base::StringPrintf(
          "Native C++ WinUI application menus do not support top-level icons "
          "(index %zu)",
          top_index);
      return false;
    }

    const ui::MenuModel* submenu = model.GetSubmenuModelAt(top_index);
    if (!submenu) {
      *error = base::StringPrintf(
          "Native C++ WinUI application menu header %zu has no submenu",
          top_index);
      return false;
    }

    for (size_t item_index = 0; item_index < submenu->GetItemCount();
         ++item_index) {
      const auto type = submenu->GetTypeAt(item_index);
      if (type != ui::MenuModel::TYPE_COMMAND &&
          type != ui::MenuModel::TYPE_SEPARATOR) {
        *error = base::StringPrintf(
            "Native C++ WinUI application menus support only normal items "
            "and separators; unsupported nested/check/radio item at %zu/%zu",
            top_index, item_index);
        return false;
      }

      if (!submenu->GetIconAt(item_index).IsEmpty()) {
        *error = base::StringPrintf(
            "Native C++ WinUI application menus do not support item icons "
            "(index %zu/%zu)",
            top_index, item_index);
        return false;
      }
    }
  }

  return true;
}

}  // namespace electron
