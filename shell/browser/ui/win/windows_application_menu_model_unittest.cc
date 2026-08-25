// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/win/windows_application_menu_model.h"

#include <string>

#include "testing/gtest/include/gtest/gtest.h"
#include "ui/gfx/image/image_unittest_util.h"
#include "ui/menus/simple_menu_model.h"

namespace electron {
namespace {

class MenuDelegate : public ui::SimpleMenuModel::Delegate {
 public:
  void ExecuteCommand(int command_id, int event_flags) override {}
};

TEST(WindowsApplicationMenuModelTest, ParsesAccessKeysAndEscapedAmpersands) {
  auto parsed = ParseWindowsApplicationMenuLabel(u"&Save && Close");
  EXPECT_EQ(u"Save & Close", parsed.text);
  EXPECT_EQ(u'S', parsed.access_key);
}

TEST(WindowsApplicationMenuModelTest, PreservesTrailingAmpersand) {
  auto parsed = ParseWindowsApplicationMenuLabel(u"Save &");
  EXPECT_EQ(u"Save &", parsed.text);
  EXPECT_EQ(0, parsed.access_key);
}

TEST(WindowsApplicationMenuModelTest, ParsesDigitAccessKey) {
  auto parsed = ParseWindowsApplicationMenuLabel(u"&1 Tools");
  EXPECT_EQ(u"1 Tools", parsed.text);
  EXPECT_EQ(u'1', parsed.access_key);
}

TEST(WindowsApplicationMenuModelTest, ComparesLocalizedAccessKeys) {
  EXPECT_TRUE(WindowsApplicationMenuAccessKeysEqual(u'\u00C5', u'\u00E5'));
  EXPECT_TRUE(WindowsApplicationMenuAccessKeysEqual(u'1', u'1'));
  EXPECT_FALSE(WindowsApplicationMenuAccessKeysEqual(u'1', u'2'));
}

TEST(WindowsApplicationMenuModelTest, Computes125PercentGeometry) {
  const auto layout = ComputeWindowsApplicationMenuLayout(40, 120);
  EXPECT_DOUBLE_EQ(1.25, layout.scale);
  EXPECT_EQ(50, layout.menu_height_pixels);
}

TEST(WindowsApplicationMenuModelTest, Computes150PercentGeometry) {
  const auto layout = ComputeWindowsApplicationMenuLayout(40, 144);
  EXPECT_DOUBLE_EQ(1.5, layout.scale);
  EXPECT_EQ(60, layout.menu_height_pixels);
}

TEST(WindowsApplicationMenuModelTest, Computes200PercentGeometry) {
  const auto layout = ComputeWindowsApplicationMenuLayout(40, 192);
  EXPECT_DOUBLE_EQ(2.0, layout.scale);
  EXPECT_EQ(80, layout.menu_height_pixels);
}

TEST(WindowsApplicationMenuModelTest, UsesOneForZeroDpi) {
  const auto layout = ComputeWindowsApplicationMenuLayout(40, 0);
  EXPECT_DOUBLE_EQ(1.0, layout.scale);
  EXPECT_EQ(40, layout.menu_height_pixels);
}

TEST(WindowsApplicationMenuModelTest, PreservesLargeTextMenuHeight) {
  const auto layout = ComputeWindowsApplicationMenuLayout(72, 192);
  EXPECT_DOUBLE_EQ(2.0, layout.scale);
  EXPECT_EQ(144, layout.menu_height_pixels);
}

TEST(WindowsApplicationMenuModelTest, AcceptsValidatedSubset) {
  MenuDelegate delegate;
  ui::SimpleMenuModel submenu(&delegate);
  submenu.AddItem(1, u"&Open");
  submenu.AddSeparator(ui::NORMAL_SEPARATOR);
  submenu.AddItem(2, u"E&xit");

  ui::SimpleMenuModel root(&delegate);
  root.AddSubMenu(10, u"&File", &submenu);

  std::string error;
  EXPECT_TRUE(ValidateWindowsApplicationMenuModel(root, &error)) << error;
}

TEST(WindowsApplicationMenuModelTest, RejectsNestedSubmenus) {
  MenuDelegate delegate;
  ui::SimpleMenuModel nested(&delegate);
  nested.AddItem(1, u"Nested item");

  ui::SimpleMenuModel submenu(&delegate);
  submenu.AddSubMenu(2, u"Nested", &nested);

  ui::SimpleMenuModel root(&delegate);
  root.AddSubMenu(10, u"&File", &submenu);

  std::string error;
  EXPECT_FALSE(ValidateWindowsApplicationMenuModel(root, &error));
  EXPECT_NE(std::string::npos, error.find("nested/check/radio"));
}

TEST(WindowsApplicationMenuModelTest, RejectsTopLevelCommands) {
  MenuDelegate delegate;
  ui::SimpleMenuModel root(&delegate);
  root.AddItem(1, u"Not a submenu");

  std::string error;
  EXPECT_FALSE(ValidateWindowsApplicationMenuModel(root, &error));
  EXPECT_NE(std::string::npos, error.find("top-level item"));
}

TEST(WindowsApplicationMenuModelTest, RejectsCheckAndRadioItems) {
  MenuDelegate delegate;
  ui::SimpleMenuModel submenu(&delegate);
  submenu.AddCheckItem(1, u"Check");

  ui::SimpleMenuModel root(&delegate);
  root.AddSubMenu(10, u"&File", &submenu);

  std::string error;
  EXPECT_FALSE(ValidateWindowsApplicationMenuModel(root, &error));
  EXPECT_NE(std::string::npos, error.find("normal items and separators"));
}

TEST(WindowsApplicationMenuModelTest, RejectsTopLevelIcons) {
  MenuDelegate delegate;
  ui::SimpleMenuModel submenu(&delegate);
  submenu.AddItem(1, u"Item");

  ui::SimpleMenuModel root(&delegate);
  root.AddSubMenuWithIcon(
      10, u"&File", &submenu,
      ui::ImageModel::FromImage(gfx::test::CreateImage(16, 16)));

  std::string error;
  EXPECT_FALSE(ValidateWindowsApplicationMenuModel(root, &error));
  EXPECT_NE(std::string::npos, error.find("top-level icons"));
}

TEST(WindowsApplicationMenuModelTest, RejectsItemIcons) {
  MenuDelegate delegate;
  ui::SimpleMenuModel submenu(&delegate);
  submenu.AddItemWithIcon(
      1, u"Item", ui::ImageModel::FromImage(gfx::test::CreateImage(16, 16)));

  ui::SimpleMenuModel root(&delegate);
  root.AddSubMenu(10, u"&File", &submenu);

  std::string error;
  EXPECT_FALSE(ValidateWindowsApplicationMenuModel(root, &error));
  EXPECT_NE(std::string::npos, error.find("item icons"));
}

}  // namespace
}  // namespace electron
