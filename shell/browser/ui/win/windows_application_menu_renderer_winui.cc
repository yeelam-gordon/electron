// Copyright (c) 2026 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/win/windows_application_menu_renderer_winui.h"

#include <windows.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iterator>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/current_thread.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "components/input/native_web_keyboard_event.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/web_contents.h"
#include "electron/grit/electron_resources.h"
#include "shell/browser/native_window_views.h"                    // nogncheck
#include "shell/browser/ui/electron_menu_model.h"                 // nogncheck
#include "shell/browser/ui/inspectable_web_contents.h"            // nogncheck
#include "shell/browser/ui/inspectable_web_contents_view.h"       // nogncheck
#include "shell/browser/ui/views/root_view.h"                     // nogncheck
#include "shell/browser/ui/win/windows_application_menu_model.h"  // nogncheck
#include "shell/browser/ui/win/windows_application_menu_renderer.h"  // nogncheck
#include "ui/base/l10n/l10n_util.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/dom/dom_key.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/native_theme/native_theme.h"
#include "ui/native_theme/native_theme_observer.h"

#define WINRT_NO_MODULE_LOCK
#define WINRT_NO_SOURCE_LOCATION
#include <MddBootstrap.h>
#ifdef GetCurrentTime
#undef GetCurrentTime
#endif
#include <winrt/Microsoft.UI.Content.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Input.h>
#include <winrt/Microsoft.UI.Xaml.Automation.h>
#include <winrt/Microsoft.UI.Xaml.Controls.Primitives.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Xaml.Input.h>
#include <winrt/Microsoft.UI.Xaml.Markup.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Microsoft.UI.Xaml.XamlTypeInfo.h>
#include <winrt/Microsoft.UI.Xaml.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.Xaml.Interop.h>

namespace electron {

namespace {

using winrt::Microsoft::UI::Content::DesktopChildSiteBridge;
using winrt::Microsoft::UI::Dispatching::DispatcherQueue;
using winrt::Microsoft::UI::Dispatching::DispatcherQueueController;
using winrt::Microsoft::UI::Xaml::Application;
using winrt::Microsoft::UI::Xaml::DependencyObject;
using winrt::Microsoft::UI::Xaml::ElementTheme;
using winrt::Microsoft::UI::Xaml::FocusState;
using winrt::Microsoft::UI::Xaml::HorizontalAlignment;
using winrt::Microsoft::UI::Xaml::ResourceDictionary;
using winrt::Microsoft::UI::Xaml::VerticalAlignment;
using winrt::Microsoft::UI::Xaml::Visibility;
using winrt::Microsoft::UI::Xaml::Automation::AutomationProperties;
using winrt::Microsoft::UI::Xaml::Controls::Grid;
using winrt::Microsoft::UI::Xaml::Controls::MenuBar;
using winrt::Microsoft::UI::Xaml::Controls::MenuBarItem;
using winrt::Microsoft::UI::Xaml::Controls::MenuFlyoutItem;
using winrt::Microsoft::UI::Xaml::Controls::MenuFlyoutPresenter;
using winrt::Microsoft::UI::Xaml::Controls::MenuFlyoutSeparator;
using winrt::Microsoft::UI::Xaml::Controls::XamlControlsResources;
using winrt::Microsoft::UI::Xaml::Controls::Primitives::Popup;
using winrt::Microsoft::UI::Xaml::Hosting::DesktopWindowXamlSource;
using winrt::Microsoft::UI::Xaml::Hosting::WindowsXamlManager;
using winrt::Microsoft::UI::Xaml::Hosting::XamlSourceFocusNavigationReason;
using winrt::Microsoft::UI::Xaml::Input::AccessKeyManager;
using winrt::Microsoft::UI::Xaml::Input::KeyboardAccelerator;
using winrt::Microsoft::UI::Xaml::Input::KeyboardAcceleratorInvokedEventArgs;
using winrt::Microsoft::UI::Xaml::Markup::IXamlMetadataProvider;
using winrt::Microsoft::UI::Xaml::Markup::XamlReader;
using winrt::Microsoft::UI::Xaml::Media::VisualTreeHelper;
using winrt::Microsoft::UI::Xaml::XamlTypeInfo::
    XamlControlsXamlMetaDataProvider;
using winrt::Windows::Foundation::Size;
using winrt::Windows::Graphics::RectInt32;
using winrt::Windows::System::VirtualKey;
using winrt::Windows::System::VirtualKeyModifiers;
using winrt::Windows::UI::Xaml::Interop::TypeName;

constexpr wchar_t kBootstrapDllName[] =
    L"Microsoft.WindowsAppRuntime.Bootstrap.dll";
constexpr uint32_t kWindowsAppRuntimeMajorVersion = 0x00020000;
constexpr int kProvisionalMenuHeightDip = 40;
constexpr int kMaximumReasonableMenuHeightDip = 256;

const char* ApartmentTypeName(APTTYPE apartment_type) {
  switch (apartment_type) {
    case APTTYPE_STA:
      return "STA";
    case APTTYPE_MTA:
      return "MTA";
    case APTTYPE_NA:
      return "NA";
    case APTTYPE_MAINSTA:
      return "MAINSTA";
    default:
      return "UNKNOWN";
  }
}

struct NativeXamlApplication
    : winrt::Microsoft::UI::Xaml::ApplicationT<NativeXamlApplication,
                                               IXamlMetadataProvider> {
  NativeXamlApplication()
      : metadata_provider_(),
        xaml_manager_(WindowsXamlManager::InitializeForCurrentThread()) {}

  auto GetXamlType(const TypeName& type) {
    return metadata_provider_.GetXamlType(type);
  }

  auto GetXamlType(const winrt::hstring& full_name) {
    return metadata_provider_.GetXamlType(full_name);
  }

  auto GetXmlnsDefinitions() {
    return metadata_provider_.GetXmlnsDefinitions();
  }

 private:
  XamlControlsXamlMetaDataProvider metadata_provider_{nullptr};
  WindowsXamlManager xaml_manager_{nullptr};
};

HMODULE GetFrameworkUdkModule() {
  HMODULE framework_udk =
      ::GetModuleHandleW(L"Microsoft.Internal.FrameworkUdk.dll");
  if (!framework_udk)
    framework_udk = ::LoadLibraryW(L"Microsoft.Internal.FrameworkUdk.dll");
  if (!framework_udk)
    winrt::throw_last_error();
  return framework_udk;
}

winrt::Microsoft::UI::WindowId GetWindowId(HWND window) {
  using GetWindowIdFunction =
      HRESULT(STDAPICALLTYPE*)(HWND, winrt::Microsoft::UI::WindowId*);
  const auto get_window_id =
      reinterpret_cast<GetWindowIdFunction>(::GetProcAddress(
          GetFrameworkUdkModule(), "Windowing_GetWindowIdFromWindow"));
  if (!get_window_id)
    winrt::throw_last_error();

  winrt::Microsoft::UI::WindowId result{};
  winrt::check_hresult(get_window_id(window, &result));
  return result;
}

HWND GetWindowFromId(winrt::Microsoft::UI::WindowId window_id) {
  using GetWindowFunction =
      HRESULT(STDAPICALLTYPE*)(winrt::Microsoft::UI::WindowId, HWND*);
  const auto get_window = reinterpret_cast<GetWindowFunction>(::GetProcAddress(
      GetFrameworkUdkModule(), "Windowing_GetWindowFromWindowId"));
  if (!get_window)
    winrt::throw_last_error();

  HWND result = nullptr;
  winrt::check_hresult(get_window(window_id, &result));
  return result;
}

std::string HresultMessage(const char* operation, HRESULT result) {
  return base::StringPrintf("%s failed with HRESULT 0x%08lX", operation,
                            static_cast<unsigned long>(result));
}

std::string WinrtErrorMessage(const char* operation,
                              const winrt::hresult_error& error) {
  return base::StringPrintf("%s failed with HRESULT 0x%08lX: %s", operation,
                            static_cast<unsigned long>(error.code().value),
                            winrt::to_string(error.message()).c_str());
}

class NativeCppWinUiRuntime {
 public:
  NativeCppWinUiRuntime() = default;

  bool EnsureInitialized(std::string* error) noexcept {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if (initialized_) {
      if (runtime_thread_id_ != ::GetCurrentThreadId()) {
        *error =
            "Native C++ WinUI runtime was initialized on a different thread";
        return false;
      }
      return true;
    }

    const char* operation = "Windows App SDK/XAML initialization";
    try {
      APTTYPE apartment_type;
      APTTYPEQUALIFIER apartment_qualifier;
      const HRESULT apartment_result =
          ::CoGetApartmentType(&apartment_type, &apartment_qualifier);
      if (FAILED(apartment_result) || (apartment_type != APTTYPE_STA &&
                                       apartment_type != APTTYPE_MAINSTA)) {
        *error =
            "Native C++ WinUI application menus require Electron's browser "
            "UI thread to be initialized as an STA";
        return false;
      }
      runtime_thread_id_ = ::GetCurrentThreadId();
      apartment_type_ = ApartmentTypeName(apartment_type);

      bootstrap_module_ = ::LoadLibraryExW(
          kBootstrapDllName, nullptr,
          LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
      if (!bootstrap_module_) {
        *error = base::StringPrintf(
            "Unable to load %ls from the Electron application directory "
            "(Win32 error %lu)",
            kBootstrapDllName, ::GetLastError());
        return false;
      }

      bootstrap_initialize_ =
          reinterpret_cast<decltype(&MddBootstrapInitialize)>(
              ::GetProcAddress(bootstrap_module_, "MddBootstrapInitialize"));
      bootstrap_shutdown_ = reinterpret_cast<decltype(&MddBootstrapShutdown)>(
          ::GetProcAddress(bootstrap_module_, "MddBootstrapShutdown"));
      if (!bootstrap_initialize_ || !bootstrap_shutdown_) {
        *error =
            "The Windows App SDK bootstrap DLL does not export the required "
            "initialization functions";
        ResetBootstrap();
        return false;
      }

      PACKAGE_VERSION minimum_version{};
      const HRESULT bootstrap_result = bootstrap_initialize_(
          kWindowsAppRuntimeMajorVersion, nullptr, minimum_version);
      if (FAILED(bootstrap_result)) {
        *error = HresultMessage("MddBootstrapInitialize", bootstrap_result);
        ResetBootstrap();
        return false;
      }
      bootstrap_initialized_ = true;
      ++runtime_initialization_count_;

      operation = "RoInitialize";
      const HRESULT ro_result = ::RoInitialize(RO_INIT_SINGLETHREADED);
      if (FAILED(ro_result))
        winrt::check_hresult(ro_result);
      ro_initialized_ = true;

      operation = "DispatcherQueue::GetForCurrentThread";
      DispatcherQueue queue = DispatcherQueue::GetForCurrentThread();
      if (!queue) {
        operation = "DispatcherQueueController::CreateOnCurrentThread";
        dispatcher_controller_ =
            DispatcherQueueController::CreateOnCurrentThread();
        ++dispatcher_queue_count_;
        queue = DispatcherQueue::GetForCurrentThread();
      }
      if (!queue)
        throw std::runtime_error(
            "DispatcherQueue is unavailable after initialization");
      dispatcher_queue_ = queue;

      operation = "XamlControlsXamlMetaDataProvider::Initialize";
      XamlControlsXamlMetaDataProvider::Initialize();

      operation = "Microsoft.UI.Xaml.Application construction";
      application_ = winrt::make<NativeXamlApplication>();
      ++xaml_application_count_;
      if (!application_.try_as<IXamlMetadataProvider>()) {
        throw std::runtime_error(
            "Microsoft.UI.Xaml.Application does not expose "
            "IXamlMetadataProvider");
      }
      xaml_metadata_provider_installed_ = true;

      operation = "WindowsXamlManager::GetForCurrentThread";
      xaml_manager_ = WindowsXamlManager::GetForCurrentThread();
      if (!xaml_manager_) {
        throw std::runtime_error(
            "WindowsXamlManager was not initialized for the browser UI "
            "thread");
      }
      xaml_manager_initialized_ = true;

      operation = "Microsoft.UI.Xaml.Application resources";
      ResourceDictionary resources = application_.Resources();
      if (!resources) {
        resources = ResourceDictionary();
        application_.Resources(resources);
      }
      controls_resources_ = XamlControlsResources();
      resources.MergedDictionaries().Append(controls_resources_);
      application_resource_dictionary_count_ =
          static_cast<int>(resources.MergedDictionaries().Size());
      if (application_resource_dictionary_count_ <= 0) {
        throw std::runtime_error(
            "XamlControlsResources was not added to Application.Resources");
      }
      xaml_controls_resources_installed_ = true;

      operation = "ContentPreTranslateMessage hook initialization";
      dispatching_module_ = ::LoadLibraryW(L"Microsoft.UI.Windowing.Core.dll");
      if (!dispatching_module_)
        winrt::throw_last_error();
      content_pretranslate_message_ =
          reinterpret_cast<ContentPreTranslateMessageFunction>(::GetProcAddress(
              dispatching_module_, "ContentPreTranslateMessage"));
      if (!content_pretranslate_message_)
        winrt::throw_last_error();
      base::CurrentUIThread::Get()->SetPreTranslateMessageCallback(
          base::BindRepeating(&NativeCppWinUiRuntime::PreTranslateMessage,
                              base::Unretained(this)));

      initialized_ = true;
      return true;
    } catch (const winrt::hresult_error& exception) {
      *error = WinrtErrorMessage(operation, exception);
    } catch (const std::exception& exception) {
      *error = base::StringPrintf(
          "Windows App SDK/XAML initialization failed: %s", exception.what());
    } catch (...) {
      *error = "Windows App SDK/XAML initialization failed";
    }

    Shutdown();
    return false;
  }

  void AddHost() { ++active_host_count_; }
  void RemoveHost() {
    CHECK_GT(active_host_count_, 0);
    --active_host_count_;
  }

  void Shutdown() noexcept {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if (active_host_count_ != 0) {
      LOG(ERROR) << "Refusing to shut down the native C++ WinUI runtime with "
                 << active_host_count_ << " active menu hosts";
      return;
    }

    try {
      if (base::CurrentUIThread::IsSet()) {
        base::CurrentUIThread::Get()->SetPreTranslateMessageCallback({});
      }
      controls_resources_ = nullptr;
      application_ = nullptr;
      xaml_manager_ = nullptr;
      dispatcher_queue_ = nullptr;
      if (dispatcher_controller_) {
        dispatcher_controller_.ShutdownQueue();
        dispatcher_controller_ = nullptr;
      }
    } catch (const winrt::hresult_error& exception) {
      LOG(ERROR) << WinrtErrorMessage("Windows App SDK/XAML shutdown",
                                      exception);
    } catch (...) {
      LOG(ERROR) << "Windows App SDK/XAML shutdown failed";
    }

    initialized_ = false;
    xaml_metadata_provider_installed_ = false;
    xaml_manager_initialized_ = false;
    xaml_controls_resources_installed_ = false;
    application_resource_dictionary_count_ = 0;
    content_pretranslate_message_ = nullptr;
    if (dispatching_module_) {
      ::FreeLibrary(dispatching_module_);
      dispatching_module_ = nullptr;
    }
    if (ro_initialized_) {
      ::RoUninitialize();
      ro_initialized_ = false;
    }
    if (bootstrap_initialized_ && bootstrap_shutdown_)
      bootstrap_shutdown_();
    bootstrap_initialized_ = false;
    runtime_thread_id_ = 0;
    apartment_type_.clear();
    ResetBootstrap();
  }

  bool initialized() const { return initialized_; }
  bool dispatcher_queue_available() const {
    return static_cast<bool>(dispatcher_queue_);
  }
  bool xaml_metadata_provider_installed() const {
    return xaml_metadata_provider_installed_;
  }
  bool xaml_manager_initialized() const { return xaml_manager_initialized_; }
  bool xaml_controls_resources_installed() const {
    return xaml_controls_resources_installed_;
  }
  int application_resource_dictionary_count() const {
    return application_resource_dictionary_count_;
  }
  int active_host_count() const { return active_host_count_; }
  uint32_t runtime_thread_id() const { return runtime_thread_id_; }
  const std::string& apartment_type() const { return apartment_type_; }
  int runtime_initialization_count() const {
    return runtime_initialization_count_;
  }
  int xaml_application_count() const { return xaml_application_count_; }
  int dispatcher_queue_count() const { return dispatcher_queue_count_; }

  bool PreTranslateMessage(const MSG& message) noexcept {
    return content_pretranslate_message_ &&
           content_pretranslate_message_(&message);
  }

 private:
  using ContentPreTranslateMessageFunction = BOOL(STDAPICALLTYPE*)(const MSG*);

  void ResetBootstrap() noexcept {
    bootstrap_initialize_ = nullptr;
    bootstrap_shutdown_ = nullptr;
    if (bootstrap_module_) {
      ::FreeLibrary(bootstrap_module_);
      bootstrap_module_ = nullptr;
    }
  }

  HMODULE bootstrap_module_ = nullptr;
  HMODULE dispatching_module_ = nullptr;
  decltype(&MddBootstrapInitialize) bootstrap_initialize_ = nullptr;
  decltype(&MddBootstrapShutdown) bootstrap_shutdown_ = nullptr;
  ContentPreTranslateMessageFunction content_pretranslate_message_ = nullptr;
  DispatcherQueue dispatcher_queue_{nullptr};
  DispatcherQueueController dispatcher_controller_{nullptr};
  Application application_{nullptr};
  WindowsXamlManager xaml_manager_{nullptr};
  XamlControlsResources controls_resources_{nullptr};
  bool bootstrap_initialized_ = false;
  bool ro_initialized_ = false;
  bool initialized_ = false;
  bool xaml_metadata_provider_installed_ = false;
  bool xaml_manager_initialized_ = false;
  bool xaml_controls_resources_installed_ = false;
  int active_host_count_ = 0;
  int runtime_initialization_count_ = 0;
  int xaml_application_count_ = 0;
  int dispatcher_queue_count_ = 0;
  int application_resource_dictionary_count_ = 0;
  uint32_t runtime_thread_id_ = 0;
  std::string apartment_type_;
};

NativeCppWinUiRuntime& GetRuntime() {
  static base::NoDestructor<NativeCppWinUiRuntime> runtime;
  return *runtime;
}

VirtualKeyModifiers ToVirtualKeyModifiers(const ui::Accelerator& accelerator) {
  auto modifiers = VirtualKeyModifiers::None;
  if (accelerator.IsCtrlDown())
    modifiers = modifiers | VirtualKeyModifiers::Control;
  if (accelerator.IsShiftDown())
    modifiers = modifiers | VirtualKeyModifiers::Shift;
  if (accelerator.IsAltDown())
    modifiers = modifiers | VirtualKeyModifiers::Menu;
  if (accelerator.IsCmdDown())
    modifiers = modifiers | VirtualKeyModifiers::Windows;
  return modifiers;
}

bool IsAltKey(const input::NativeWebKeyboardEvent& event) {
  return event.windows_key_code == ui::VKEY_MENU;
}

bool IsAltModifier(const input::NativeWebKeyboardEvent& event) {
  using Mods = input::NativeWebKeyboardEvent::Modifiers;
  return (event.GetModifiers() & Mods::kKeyModifiers) == Mods::kAltKey;
}

std::optional<char16_t> AccessKeyFromEvent(
    const input::NativeWebKeyboardEvent& event) {
  const ui::DomKey dom_key(static_cast<ui::DomKey::Base>(event.dom_key));
  if (!dom_key.IsCharacter())
    return std::nullopt;
  const uint32_t character = dom_key.ToCharacter();
  if (character == 0 || character > 0xFFFF)
    return std::nullopt;
  return static_cast<char16_t>(character);
}

winrt::hstring ToHString(std::u16string_view value) {
  return winrt::hstring(base::UTF16ToWide(value));
}

winrt::hstring AccessKeyHString(char16_t value) {
  if (!value)
    return {};
  const wchar_t text[] = {static_cast<wchar_t>(value), L'\0'};
  return winrt::hstring(text);
}

class NativeCppWinUiApplicationMenuRenderer final
    : public WindowsApplicationMenuRenderer,
      public ui::NativeThemeObserver {
 public:
  NativeCppWinUiApplicationMenuRenderer(NativeWindowViews* window,
                                        RootView* root_view)
      : window_(window), root_view_(root_view) {}

  ~NativeCppWinUiApplicationMenuRenderer() override { OnWindowDestroying(); }

  bool SetMenu(ElectronMenuModel* menu_model, std::string* error) override {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if (destroyed_) {
      *error = "Native C++ WinUI application menu host is already destroyed";
      last_error_ = *error;
      return false;
    }
    try {
      if (!menu_model) {
        const uint64_t generation = ++menu_generation_;
        ClearMenuForGeneration(generation);
        return true;
      }

      if (!ValidateWindowsApplicationMenuModel(*menu_model, error)) {
        last_error_ = *error;
        return false;
      }
      if (!window_->has_frame()) {
        *error =
            "Native C++ WinUI application menus currently require a framed "
            "Electron window";
        last_error_ = *error;
        return false;
      }

      if (!GetRuntime().EnsureInitialized(error)) {
        last_error_ = *error;
        return false;
      }
      EnsureHost();

      auto projection = BuildProjection(menu_model);
      ApplyTheme(projection.get());
      const uint64_t generation = ++menu_generation_;
      if (!CloseActiveSubmenu() || !IsGenerationCurrent(generation))
        return true;

      winrt::Microsoft::UI::Xaml::UIElement previous_content{nullptr};
      if (projection_)
        previous_content = projection_->root;
      const bool had_menu = HasMenu();
      const bool was_visible = visible_;
      source_.Content(projection->root);

      int measured_height = 0;
      std::string measured_source;
      try {
        std::tie(measured_height, measured_source) =
            MeasureMenu(projection->menu_bar);
      } catch (const std::runtime_error&) {
        measured_height = kProvisionalMenuHeightDip;
        measured_source = "provisional-live-layout";
      } catch (...) {
        source_.Content(previous_content);
        throw;
      }

      if (!IsGenerationCurrent(generation)) {
        source_.Content(previous_content);
        return true;
      }
      if (projection_)
        projection_->DetachHandlers();
      projection_ = std::move(projection);
      menu_model_ = menu_model->GetWeakPtr();
      menu_height_dip_ = measured_height;
      menu_height_source_ = std::move(measured_source);
      root_view_->RegisterAcceleratorsWithFocusManager(menu_model);
      if (!HasMenu())
        visible_ = false;
      else
        visible_ = had_menu ? was_visible : !auto_hide_;
      if (!LayoutHost()) {
        *error = last_error_;
        FailClosedClearMenu();
        return false;
      }
      ScheduleMeasurement(generation);
      last_error_.clear();
      return true;
    } catch (const winrt::hresult_error& exception) {
      *error =
          WinrtErrorMessage("Native C++ WinUI menu installation", exception);
    } catch (const std::exception& exception) {
      *error = base::StringPrintf(
          "Native C++ WinUI menu installation failed: %s", exception.what());
    } catch (...) {
      *error = "Native C++ WinUI menu installation failed";
    }

    last_error_ = *error;
    return false;
  }

  bool IsMenuModel(const ElectronMenuModel* menu_model) const override {
    return !destroyed_ && menu_model_.get() == menu_model;
  }

  bool HasMenu() const override { return projection_ && menu_model_; }

  int GetMenuHeight() const override { return menu_height_dip_; }

  void SetAutoHide(bool auto_hide) override { auto_hide_ = auto_hide; }

  bool IsAutoHide() const override { return auto_hide_; }

  void SetVisible(bool visible) override {
    if (destroyed_ || !HasMenu())
      return;
    if (!visible) {
      ExitAccessKeyDisplayMode();
      try {
        if (observed_menu_popup_ && observed_menu_popup_.IsOpen())
          observed_menu_popup_.IsOpen(false);
      } catch (...) {
      }
      if (!CloseActiveSubmenu() || destroyed_ || !HasMenu())
        return;
    }
    visible_ = visible;
    LayoutHost();
  }

  bool IsVisible() const override { return visible_; }

  void HandleKeyEvent(const input::NativeWebKeyboardEvent& event) override {
    if (destroyed_ || !HasMenu())
      return;

    if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown &&
        IsAltKey(event)) {
      alt_pressed_ = true;
      return;
    }

    if (event.GetType() == blink::WebInputEvent::Type::kKeyUp &&
        IsAltKey(event) && alt_pressed_) {
      alt_pressed_ = false;
      if (auto_hide_)
        SetVisible(!visible_);
      if (visible_) {
        FocusFirstHeader(false);
        EnterAccessKeyDisplayMode();
      }
      return;
    }

    if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown &&
        event.windows_key_code == ui::VKEY_F10 &&
        (event.GetModifiers() &
         input::NativeWebKeyboardEvent::Modifiers::kKeyModifiers) == 0) {
      alt_pressed_ = false;
      SetVisible(true);
      FocusFirstHeader(false);
      EnterAccessKeyDisplayMode();
      return;
    }

    if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown &&
        IsAltModifier(event)) {
      alt_pressed_ = false;
      if (const auto key = AccessKeyFromEvent(event)) {
        for (size_t index = 0; index < projection_->headers.size(); ++index) {
          const auto& header = projection_->headers[index];
          if (header.visible && header.enabled &&
              WindowsApplicationMenuAccessKeysEqual(header.access_key, *key)) {
            SetVisible(true);
            FocusHeader(index, true);
            return;
          }
        }
      }
    }

    if (!IsAltKey(event))
      alt_pressed_ = false;
  }

  void ResetAltState() override { alt_pressed_ = false; }

  void OnWindowBoundsChanged() override {
    if (host_initialized_)
      LayoutHost();
  }

  void OnWindowDestroying() override {
    if (destroyed_)
      return;
    ++menu_generation_;
    destroyed_ = true;

    DetachObservedMenuPopup();
    ExitAccessKeyDisplayMode();
    CloseActiveSubmenu();
    root_view_->UnregisterAcceleratorsWithFocusManager();
    root_view_->SetExternalTopInset(0);
    if (theme_observing_) {
      ui::NativeTheme::GetInstanceForNativeUi()->RemoveObserver(this);
      theme_observing_ = false;
    }

    try {
      if (projection_)
        projection_->DetachHandlers();
      projection_.reset();
      menu_model_.reset();
      if (source_) {
        if (take_focus_token_.value != 0)
          source_.TakeFocusRequested(take_focus_token_);
        site_bridge_.Hide();
        source_.Content(nullptr);
        source_.Close();
      }
    } catch (const winrt::hresult_error& exception) {
      LOG(ERROR) << WinrtErrorMessage("Native C++ WinUI host teardown",
                                      exception);
    } catch (...) {
      LOG(ERROR) << "Native C++ WinUI host teardown failed";
    }

    take_focus_token_ = {};
    site_bridge_ = nullptr;
    source_ = nullptr;
    xaml_host_window_ = nullptr;
    if (container_window_) {
      ::DestroyWindow(container_window_);
      container_window_ = nullptr;
    }
    host_bounds_pixels_ = gfx::Rect();
    if (host_initialized_) {
      GetRuntime().RemoveHost();
      host_initialized_ = false;
    }
    weak_factory_.InvalidateWeakPtrs();
  }

  WindowsApplicationMenuDiagnostics GetDiagnostics() const override {
    WindowsApplicationMenuDiagnostics diagnostics;
    diagnostics.native_renderer_requested = true;
    diagnostics.native_renderer_compiled = true;
    diagnostics.views_application_menu_compiled = false;
    diagnostics.build_identity = "native-cpp-winui-only";
    diagnostics.native_renderer_active = HasMenu();
    diagnostics.runtime_initialized = GetRuntime().initialized();
    diagnostics.xaml_initialized = host_initialized_;
    diagnostics.dispatcher_queue_available =
        GetRuntime().dispatcher_queue_available();
    diagnostics.xaml_metadata_provider_installed =
        GetRuntime().xaml_metadata_provider_installed();
    diagnostics.xaml_manager_initialized =
        GetRuntime().xaml_manager_initialized();
    diagnostics.xaml_controls_resources_installed =
        GetRuntime().xaml_controls_resources_installed();
    diagnostics.container_window_visible =
        container_window_ && ::IsWindowVisible(container_window_);
    diagnostics.xaml_host_window_visible =
        xaml_host_window_ && ::IsWindowVisible(xaml_host_window_);
    diagnostics.menu_popup_observed = static_cast<bool>(observed_menu_popup_);
    diagnostics.renderer = "native-cpp-winui";
    diagnostics.menu_visible = visible_;
    diagnostics.menu_auto_hide = auto_hide_;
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
    diagnostics.winui_menu_bar_count = HasMenu() ? 1 : 0;
    diagnostics.top_level_header_count =
        projection_ ? static_cast<int>(projection_->headers.size()) : 0;
    if (projection_) {
      diagnostics.visible_top_level_header_count =
          static_cast<int>(std::ranges::count_if(
              projection_->headers,
              [](const ProjectedHeader& header) { return header.visible; }));
    }
    diagnostics.menu_height_dip = menu_height_dip_;
    diagnostics.menu_height_pixels = menu_height_pixels_;
    diagnostics.root_content_inset_dip = root_view_->GetMainView()->y();
    diagnostics.runtime_initialization_count =
        GetRuntime().runtime_initialization_count();
    diagnostics.xaml_application_count = GetRuntime().xaml_application_count();
    diagnostics.dispatcher_queue_count = GetRuntime().dispatcher_queue_count();
    diagnostics.application_resource_dictionary_count =
        GetRuntime().application_resource_dictionary_count();
    diagnostics.active_host_count = GetRuntime().active_host_count();
    diagnostics.runtime_thread_id = GetRuntime().runtime_thread_id();
    diagnostics.window_thread_id =
        window_->GetAcceleratedWidget()
            ? ::GetWindowThreadProcessId(window_->GetAcceleratedWidget(),
                                         nullptr)
            : 0;
    diagnostics.apartment_type = GetRuntime().apartment_type();
    diagnostics.menu_height_source = menu_height_source_;
    diagnostics.last_error = last_error_;
    diagnostics.host_bounds_pixels = host_bounds_pixels_;
    diagnostics.content_bounds_dip = root_view_->GetMainView()->bounds();
    try {
      if (projection_) {
        diagnostics.menu_is_loaded = projection_->menu_bar.IsLoaded();
        diagnostics.menu_actual_height_dip =
            projection_->menu_bar.ActualHeight();
        diagnostics.menu_desired_height_dip =
            projection_->menu_bar.DesiredSize().Height;
        diagnostics.xaml_root_available =
            static_cast<bool>(projection_->menu_bar.XamlRoot());
        if (diagnostics.xaml_root_available) {
          diagnostics.xaml_rasterization_scale =
              projection_->menu_bar.XamlRoot().RasterizationScale();
        }
      }
    } catch (...) {
    }
    return diagnostics;
  }

  void OnNativeThemeUpdated(ui::NativeTheme* observed_theme) override {
    ApplyTheme();
  }

 private:
  enum class InvocationSource {
    kMenu,
    kAccelerator,
  };

  struct ProjectedItem {
    size_t model_index = 0;
    bool separator = false;
    MenuFlyoutItem item{nullptr};
    MenuFlyoutSeparator separator_control{nullptr};
    KeyboardAccelerator accelerator{nullptr};
    winrt::event_token click_token{};
    winrt::event_token pointer_pressed_token{};
    winrt::event_token accelerator_token{};
  };

  struct ProjectedHeader {
    size_t model_index = 0;
    MenuBarItem control{nullptr};
    std::vector<ProjectedItem> items;
    winrt::event_token pointer_pressed_token{};
    winrt::event_token access_key_invoked_token{};
    winrt::event_token key_down_token{};
    winrt::event_token got_focus_token{};
    char16_t access_key = 0;
    bool visible = false;
    bool enabled = false;
  };

  struct Projection {
    Grid root{nullptr};
    MenuBar menu_bar{nullptr};
    std::vector<ProjectedHeader> headers;
    winrt::event_token size_changed_token{};
    winrt::event_token key_down_token{};

    void DetachHandlers() noexcept {
      try {
        if (menu_bar && size_changed_token.value != 0)
          menu_bar.SizeChanged(size_changed_token);
        if (menu_bar && key_down_token.value != 0)
          menu_bar.KeyDown(key_down_token);
        for (auto& header : headers) {
          if (header.control && header.pointer_pressed_token.value != 0)
            header.control.PointerPressed(header.pointer_pressed_token);
          if (header.control && header.access_key_invoked_token.value != 0)
            header.control.AccessKeyInvoked(header.access_key_invoked_token);
          if (header.control && header.key_down_token.value != 0)
            header.control.KeyDown(header.key_down_token);
          if (header.control && header.got_focus_token.value != 0)
            header.control.GotFocus(header.got_focus_token);
          for (auto& item : header.items) {
            if (item.item && item.click_token.value != 0)
              item.item.Click(item.click_token);
            if (item.item && item.pointer_pressed_token.value != 0)
              item.item.PointerPressed(item.pointer_pressed_token);
            if (item.accelerator && item.accelerator_token.value != 0)
              item.accelerator.Invoked(item.accelerator_token);
          }
        }
      } catch (...) {
      }
    }
  };

  void EnsureHost() {
    if (host_initialized_)
      return;

    if (!window_->GetAcceleratedWidget())
      throw std::runtime_error("Electron HWND is unavailable");

    const DWORD window_thread =
        ::GetWindowThreadProcessId(window_->GetAcceleratedWidget(), nullptr);
    if (window_thread != ::GetCurrentThreadId()) {
      throw std::runtime_error(
          "Electron HWND and native WinUI host are on different threads");
    }

    try {
      container_window_ = ::CreateWindowExW(
          0, L"STATIC", nullptr,
          WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, 1, 1,
          window_->GetAcceleratedWidget(), nullptr, ::GetModuleHandleW(nullptr),
          nullptr);
      if (!container_window_)
        winrt::throw_last_error();

      source_ = DesktopWindowXamlSource();
      source_.Initialize(GetWindowId(container_window_));
      source_.ShouldConstrainPopupsToWorkArea(true);
      site_bridge_ = source_.SiteBridge();
      if (!site_bridge_)
        throw std::runtime_error("DesktopChildSiteBridge is unavailable");
      xaml_host_window_ = GetWindowFromId(site_bridge_.WindowId());
      if (!xaml_host_window_)
        throw std::runtime_error("XAML host HWND is unavailable");

      const LONG_PTR style = ::GetWindowLongPtrW(xaml_host_window_, GWL_STYLE);
      ::SetLastError(ERROR_SUCCESS);
      const LONG_PTR previous_style =
          ::SetWindowLongPtrW(xaml_host_window_, GWL_STYLE,
                              style | WS_CHILD | WS_VISIBLE | WS_TABSTOP);
      if (previous_style == 0 && ::GetLastError() != ERROR_SUCCESS)
        winrt::throw_last_error();

      take_focus_token_ = source_.TakeFocusRequested(
          [weak = weak_factory_.GetWeakPtr()](
              const DesktopWindowXamlSource&,
              const winrt::Microsoft::UI::Xaml::Hosting::
                  DesktopWindowXamlSourceTakeFocusRequestedEventArgs& args) {
            if (!weak)
              return;
            const auto reason = args.Request().Reason();
            if (reason == XamlSourceFocusNavigationReason::First ||
                reason == XamlSourceFocusNavigationReason::Last) {
              weak->RestoreContentFocus();
            }
          });
      ui::NativeTheme::GetInstanceForNativeUi()->AddObserver(this);
      theme_observing_ = true;
      GetRuntime().AddHost();
      host_initialized_ = true;
    } catch (...) {
      ResetHostAfterFailedInitialization();
      throw;
    }
  }

  void ResetHostAfterFailedInitialization() noexcept {
    if (theme_observing_) {
      ui::NativeTheme::GetInstanceForNativeUi()->RemoveObserver(this);
      theme_observing_ = false;
    }
    try {
      if (source_) {
        if (take_focus_token_.value != 0)
          source_.TakeFocusRequested(take_focus_token_);
        source_.Content(nullptr);
        source_.Close();
      }
    } catch (...) {
    }
    take_focus_token_ = {};
    site_bridge_ = nullptr;
    source_ = nullptr;
    xaml_host_window_ = nullptr;
    if (container_window_) {
      ::DestroyWindow(container_window_);
      container_window_ = nullptr;
    }
  }

  std::unique_ptr<Projection> BuildProjection(ElectronMenuModel* menu_model) {
    auto projection = std::make_unique<Projection>();
    projection->root =
        XamlReader::Load(
            LR"(<Grid xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" Background="{ThemeResource ApplicationPageBackgroundThemeBrush}" />)")
            .as<Grid>();
    projection->menu_bar = MenuBar();
    projection->menu_bar.VerticalAlignment(VerticalAlignment::Top);
    projection->menu_bar.HorizontalAlignment(HorizontalAlignment::Stretch);
    AutomationProperties::SetAutomationId(projection->menu_bar,
                                          L"NativeCppWinUiApplicationMenu");
    AutomationProperties::SetName(projection->menu_bar,
                                  ToHString(l10n_util::GetStringUTF16(
                                      IDS_APPLICATION_MENU_ACCESSIBLE_NAME)));
    projection->root.Children().Append(projection->menu_bar);

    for (size_t top_index = 0; top_index < menu_model->GetItemCount();
         ++top_index) {
      ProjectedHeader projected_header;
      projected_header.model_index = top_index;
      projected_header.control = MenuBarItem();
      AutomationProperties::SetAutomationId(
          projected_header.control, winrt::to_hstring(base::StringPrintf(
                                        "NativeCppWinUiMenu%zu", top_index)));

      ElectronMenuModel* submenu = menu_model->GetSubmenuModelAt(top_index);
      for (size_t item_index = 0; item_index < submenu->GetItemCount();
           ++item_index) {
        ProjectedItem projected_item;
        projected_item.model_index = item_index;
        projected_item.separator =
            submenu->GetTypeAt(item_index) == ElectronMenuModel::TYPE_SEPARATOR;
        if (projected_item.separator) {
          projected_item.separator_control = MenuFlyoutSeparator();
          projected_header.control.Items().Append(
              projected_item.separator_control);
        } else {
          projected_item.item = MenuFlyoutItem();
          AutomationProperties::SetAutomationId(
              projected_item.item,
              winrt::to_hstring(base::StringPrintf(
                  "NativeCppWinUiMenu%zuItem%zu", top_index, item_index)));
          projected_item.click_token = projected_item.item.Click(
              [weak = weak_factory_.GetWeakPtr(),
               weak_submenu = submenu->GetWeakPtr(),
               item_index](const winrt::Windows::Foundation::IInspectable&,
                           const winrt::Microsoft::UI::Xaml::RoutedEventArgs&) {
                if (weak)
                  weak->InvokeMenuItem(weak_submenu, item_index,
                                       weak->ConsumePointerEventFlags(),
                                       InvocationSource::kMenu);
              });
          projected_item.pointer_pressed_token =
              projected_item.item.PointerPressed(
                  [weak = weak_factory_.GetWeakPtr()](
                      const winrt::Windows::Foundation::IInspectable&,
                      const winrt::Microsoft::UI::Xaml::Input::
                          PointerRoutedEventArgs&) {
                    if (weak)
                      weak->RecordPointerEventFlags();
                  });

          projected_item.accelerator = KeyboardAccelerator();
          projected_item.accelerator.IsEnabled(false);
          projected_item.accelerator_token = projected_item.accelerator.Invoked(
              [weak = weak_factory_.GetWeakPtr(),
               weak_submenu = submenu->GetWeakPtr(),
               item_index](const KeyboardAccelerator&,
                           const KeyboardAcceleratorInvokedEventArgs& args) {
                if (!weak || !weak_submenu)
                  return;
                ui::Accelerator accelerator;
                if (!weak_submenu->GetAcceleratorAtWithParams(item_index, true,
                                                              &accelerator)) {
                  return;
                }
                if (weak->InvokeMenuItem(weak_submenu, item_index,
                                         accelerator.modifiers(),
                                         InvocationSource::kAccelerator)) {
                  args.Handled(true);
                }
              });
          projected_item.item.KeyboardAccelerators().Append(
              projected_item.accelerator);
          projected_header.control.Items().Append(projected_item.item);
        }
        projected_header.items.push_back(std::move(projected_item));
      }

      projected_header
          .pointer_pressed_token = projected_header.control.PointerPressed(
          [weak = weak_factory_.GetWeakPtr(), top_index](
              const winrt::Windows::Foundation::IInspectable& sender,
              const winrt::Microsoft::UI::Xaml::Input::PointerRoutedEventArgs&
                  args) {
            if (weak) {
              const auto element =
                  sender.try_as<winrt::Microsoft::UI::Xaml::UIElement>();
              if (!element || !args.GetCurrentPoint(element)
                                   .Properties()
                                   .IsLeftButtonPressed()) {
                return;
              }
              weak->CaptureContentFocus();
              weak->BeginSubmenu(top_index);
              weak->SchedulePopupObservation();
            }
          });
      projected_header.access_key_invoked_token =
          projected_header.control.AccessKeyInvoked(
              [weak = weak_factory_.GetWeakPtr(), top_index](
                  const winrt::Microsoft::UI::Xaml::UIElement&,
                  const winrt::Microsoft::UI::Xaml::Input::
                      AccessKeyInvokedEventArgs&) {
                if (weak) {
                  weak->CaptureContentFocus();
                  weak->BeginSubmenu(top_index);
                  weak->SchedulePopupObservation();
                }
              });
      projected_header.key_down_token = projected_header.control.KeyDown(
          [weak = weak_factory_.GetWeakPtr(), top_index](
              const winrt::Windows::Foundation::IInspectable&,
              const winrt::Microsoft::UI::Xaml::Input::KeyRoutedEventArgs&
                  args) {
            if (weak && (args.Key() == VirtualKey::Enter ||
                         args.Key() == VirtualKey::Space ||
                         args.Key() == VirtualKey::Down)) {
              weak->BeginSubmenu(top_index);
              weak->SchedulePopupObservation();
            }
          });
      projected_header.got_focus_token = projected_header.control.GotFocus(
          [weak = weak_factory_.GetWeakPtr(), top_index](
              const winrt::Windows::Foundation::IInspectable&,
              const winrt::Microsoft::UI::Xaml::RoutedEventArgs&) {
            if (weak)
              weak->OnHeaderGotFocus(top_index);
          });

      projection->menu_bar.Items().Append(projected_header.control);
      projection->headers.push_back(std::move(projected_header));
    }

    projection->size_changed_token = projection->menu_bar.SizeChanged(
        [weak = weak_factory_.GetWeakPtr(),
         projected_bar = projection->menu_bar](
            const winrt::Windows::Foundation::IInspectable&,
            const winrt::Microsoft::UI::Xaml::SizeChangedEventArgs& args) {
          if (!weak || !weak->projection_ ||
              winrt::get_abi(weak->projection_->menu_bar) !=
                  winrt::get_abi(projected_bar)) {
            return;
          }
          weak->UpdateMeasuredHeight(args.NewSize().Height, "actual-height");
        });
    projection->key_down_token = projection->menu_bar.KeyDown(
        [weak = weak_factory_.GetWeakPtr()](
            const winrt::Windows::Foundation::IInspectable&,
            const winrt::Microsoft::UI::Xaml::Input::KeyRoutedEventArgs& args) {
          if (weak && args.Key() == VirtualKey::Escape) {
            args.Handled(true);
            weak->RestoreContentFocus();
          }
        });

    RefreshProjection(*projection, menu_model);
    return projection;
  }

  void RefreshProjection(Projection& projection,
                         ElectronMenuModel* menu_model) {
    for (auto& header : projection.headers) {
      auto label = ParseWindowsApplicationMenuLabel(
          menu_model->GetLabelAt(header.model_index));
      header.control.Title(ToHString(label.text));
      header.control.AccessKey(AccessKeyHString(label.access_key));
      header.enabled = menu_model->IsEnabledAt(header.model_index);
      header.visible = menu_model->IsVisibleAt(header.model_index);
      header.access_key = label.access_key;
      header.control.IsEnabled(header.enabled);
      header.control.Visibility(header.visible ? Visibility::Visible
                                               : Visibility::Collapsed);
      AutomationProperties::SetName(header.control, ToHString(label.text));

      ElectronMenuModel* submenu =
          menu_model->GetSubmenuModelAt(header.model_index);
      for (auto& item : header.items) {
        const bool visible = submenu->IsVisibleAt(item.model_index);
        if (item.separator) {
          item.separator_control.Visibility(visible ? Visibility::Visible
                                                    : Visibility::Collapsed);
          continue;
        }

        auto item_label = ParseWindowsApplicationMenuLabel(
            submenu->GetLabelAt(item.model_index));
        item.item.Text(ToHString(item_label.text));
        item.item.AccessKey(AccessKeyHString(item_label.access_key));
        item.item.IsEnabled(submenu->IsEnabledAt(item.model_index));
        item.item.Visibility(visible ? Visibility::Visible
                                     : Visibility::Collapsed);
        AutomationProperties::SetName(item.item, ToHString(item_label.text));

        ui::Accelerator accelerator;
        if (submenu->GetAcceleratorAtWithParams(item.model_index, true,
                                                &accelerator)) {
          const winrt::hstring shortcut =
              ToHString(accelerator.GetShortcutText());
          item.item.KeyboardAcceleratorTextOverride(shortcut);
          AutomationProperties::SetAcceleratorKey(item.item, shortcut);
          if (item.accelerator) {
            item.accelerator.Key(
                static_cast<VirtualKey>(accelerator.key_code()));
            item.accelerator.Modifiers(ToVirtualKeyModifiers(accelerator));
            item.accelerator.IsEnabled(
                submenu->ShouldRegisterAcceleratorAt(item.model_index) &&
                submenu->IsEnabledAt(item.model_index) &&
                (visible || submenu->WorksWhenHiddenAt(item.model_index)));
          }
        } else {
          item.item.KeyboardAcceleratorTextOverride(L"");
          AutomationProperties::SetAcceleratorKey(item.item, L"");
          if (item.accelerator)
            item.accelerator.IsEnabled(false);
        }
      }
    }
  }

  bool ProjectionMatchesModel(const Projection& projection,
                              ElectronMenuModel* menu_model) const {
    if (!menu_model ||
        projection.headers.size() != menu_model->GetItemCount()) {
      return false;
    }
    for (const auto& header : projection.headers) {
      if (header.model_index >= menu_model->GetItemCount() ||
          menu_model->GetTypeAt(header.model_index) !=
              ElectronMenuModel::TYPE_SUBMENU) {
        return false;
      }
      ElectronMenuModel* submenu =
          menu_model->GetSubmenuModelAt(header.model_index);
      if (!submenu || header.items.size() != submenu->GetItemCount())
        return false;
      for (const auto& item : header.items) {
        if (item.model_index >= submenu->GetItemCount())
          return false;
        const bool separator = submenu->GetTypeAt(item.model_index) ==
                               ElectronMenuModel::TYPE_SEPARATOR;
        if (separator != item.separator)
          return false;
      }
    }
    return true;
  }

  std::pair<int, std::string> MeasureMenu(const MenuBar& menu_bar) const {
    RECT client_rect{};
    if (!::GetClientRect(window_->GetAcceleratedWidget(), &client_rect))
      winrt::throw_last_error();

    const double scale =
        ComputeWindowsApplicationMenuLayout(
            0, ::GetDpiForWindow(window_->GetAcceleratedWidget()))
            .scale;
    const double width_dip =
        std::max(1.0, (client_rect.right - client_rect.left) / scale);
    const double height_dip =
        std::max(1.0, (client_rect.bottom - client_rect.top) / scale);
    const char* operation = "MenuBar.ApplyTemplate";
    try {
      menu_bar.ApplyTemplate();
      operation = "MenuBar.Measure";
      menu_bar.Measure(
          Size{static_cast<float>(width_dip), static_cast<float>(height_dip)});

      operation = "MenuBar.ActualHeight";
      const double actual_height = menu_bar.ActualHeight();
      operation = "MenuBar.DesiredSize";
      const double desired_height = menu_bar.DesiredSize().Height;
      const bool actual_valid =
          std::isfinite(actual_height) && actual_height > 0 &&
          actual_height <= kMaximumReasonableMenuHeightDip;
      const bool desired_valid =
          std::isfinite(desired_height) && desired_height > 0 &&
          desired_height <= kMaximumReasonableMenuHeightDip;
      if (!actual_valid && !desired_valid) {
        throw std::runtime_error(base::StringPrintf(
            "MenuBar produced invalid layout sizes (actual %.3f, desired "
            "%.3f)",
            actual_height, desired_height));
      }

      const bool use_actual =
          actual_valid && (!desired_valid || actual_height >= desired_height);
      const double measured_height =
          use_actual ? actual_height : desired_height;
      return {std::max(1, static_cast<int>(std::ceil(measured_height))),
              use_actual ? "actual-height" : "desired-size"};
    } catch (const winrt::hresult_error& exception) {
      throw winrt::hresult_error(
          exception.code(),
          winrt::to_hstring(base::StringPrintf(
              "%s: %s", operation,
              winrt::to_string(exception.message()).c_str())));
    }
  }

  void ScheduleMeasurement(uint64_t generation) {
    constexpr base::TimeDelta delays[] = {
        base::Milliseconds(0), base::Milliseconds(25), base::Milliseconds(100),
        base::Milliseconds(250), base::Milliseconds(500)};
    for (size_t index = 0; index < std::size(delays); ++index) {
      base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(
              [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
                 uint64_t generation, bool final_attempt) {
                if (weak)
                  weak->TryMeasureActiveMenu(generation, final_attempt);
              },
              weak_factory_.GetWeakPtr(), generation,
              index + 1 == std::size(delays)),
          delays[index]);
    }
  }

  void TryMeasureActiveMenu(uint64_t generation, bool final_attempt) {
    if (!IsGenerationCurrent(generation) || !projection_)
      return;
    try {
      const auto [height, source] = MeasureMenu(projection_->menu_bar);
      menu_height_source_ = source;
      UpdateMeasuredHeight(height, source.c_str());
      last_error_.clear();
    } catch (const winrt::hresult_error& exception) {
      last_error_ =
          WinrtErrorMessage("Native C++ WinUI menu measurement", exception);
      LOG(ERROR) << last_error_;
      if (final_attempt)
        FailClosedClearMenu();
    } catch (const std::exception& exception) {
      if (final_attempt) {
        last_error_ = base::StringPrintf(
            "Native C++ WinUI menu measurement failed: %s", exception.what());
        LOG(ERROR) << last_error_;
        FailClosedClearMenu();
      }
    } catch (...) {
      if (final_attempt) {
        last_error_ = "Native C++ WinUI menu measurement failed";
        LOG(ERROR) << last_error_;
        FailClosedClearMenu();
      }
    }
  }

  void UpdateMeasuredHeight(double height, const char* source) {
    if (!std::isfinite(height) || height <= 0)
      return;
    const int rounded_height = std::max(1, static_cast<int>(std::ceil(height)));
    if (rounded_height == menu_height_dip_)
      return;
    menu_height_dip_ = rounded_height;
    menu_height_source_ = source;
    LayoutHost();
  }

  bool LayoutHost() noexcept {
    try {
      if (!host_initialized_)
        return true;

      if (!HasMenu() || !visible_) {
        site_bridge_.Hide();
        ::ShowWindow(container_window_, SW_HIDE);
        root_view_->SetExternalTopInset(0);
        root_view_->DeprecatedLayoutImmediately();
        host_bounds_pixels_ = gfx::Rect();
        menu_height_pixels_ = 0;
        return true;
      }

      RECT client_rect{};
      if (!::GetClientRect(window_->GetAcceleratedWidget(), &client_rect))
        winrt::throw_last_error();
      const int width =
          std::max(0, static_cast<int>(client_rect.right - client_rect.left));
      const auto layout = ComputeWindowsApplicationMenuLayout(
          menu_height_dip_, ::GetDpiForWindow(window_->GetAcceleratedWidget()));
      const float scale = static_cast<float>(layout.scale);
      menu_height_pixels_ = layout.menu_height_pixels;
      ::SetWindowPos(container_window_, HWND_TOP, 0, 0, width,
                     menu_height_pixels_, SWP_NOACTIVATE | SWP_SHOWWINDOW);
      site_bridge_.OverrideScale(scale);
      site_bridge_.MoveAndResize(RectInt32{0, 0, width, menu_height_pixels_});
      site_bridge_.Show();
      ::ShowWindow(xaml_host_window_, SW_SHOWNOACTIVATE);
      site_bridge_.MoveInZOrderAtTop();
      root_view_->SetExternalTopInset(menu_height_dip_);
      root_view_->DeprecatedLayoutImmediately();
      host_bounds_pixels_ = gfx::Rect(0, 0, width, menu_height_pixels_);
      return true;
    } catch (const winrt::hresult_error& exception) {
      last_error_ =
          WinrtErrorMessage("Native C++ WinUI menu layout", exception);
      LOG(ERROR) << last_error_;
    } catch (const std::exception& exception) {
      last_error_ = base::StringPrintf(
          "Native C++ WinUI menu layout failed: %s", exception.what());
      LOG(ERROR) << last_error_;
    } catch (...) {
      last_error_ = "Native C++ WinUI menu layout failed";
      LOG(ERROR) << last_error_;
    }
    return false;
  }

  struct MenuStateToken {
    uint64_t generation = 0;
    base::WeakPtr<ElectronMenuModel> menu;
    raw_ptr<Projection> projection = nullptr;
  };

  bool IsGenerationCurrent(uint64_t generation) const {
    return !destroyed_ && generation == menu_generation_;
  }

  void EnterAccessKeyDisplayMode() noexcept {
    try {
      if (projection_ && projection_->menu_bar.XamlRoot())
        AccessKeyManager::EnterDisplayMode(projection_->menu_bar.XamlRoot());
    } catch (const winrt::hresult_error& exception) {
      last_error_ = WinrtErrorMessage(
          "Native C++ WinUI access-key display entry", exception);
      LOG(ERROR) << last_error_;
    } catch (...) {
      last_error_ = "Native C++ WinUI access-key display entry failed";
      LOG(ERROR) << last_error_;
    }
  }

  void ExitAccessKeyDisplayMode() noexcept {
    try {
      if (AccessKeyManager::IsDisplayModeEnabled())
        AccessKeyManager::ExitDisplayMode();
    } catch (const winrt::hresult_error& exception) {
      last_error_ = WinrtErrorMessage(
          "Native C++ WinUI access-key display exit", exception);
      LOG(ERROR) << last_error_;
    } catch (...) {
      last_error_ = "Native C++ WinUI access-key display exit failed";
      LOG(ERROR) << last_error_;
    }
  }

  MenuStateToken CaptureMenuState() const {
    return {menu_generation_, menu_model_, projection_.get()};
  }

  bool IsMenuStateCurrent(const MenuStateToken& token) const {
    return IsGenerationCurrent(token.generation) &&
           token.menu.get() == menu_model_.get() &&
           token.projection == projection_.get();
  }

  bool CloseActiveSubmenu() {
    const MenuStateToken token = CaptureMenuState();
    auto submenu = active_submenu_;
    active_submenu_.reset();
    if (submenu)
      submenu->MenuWillClose();
    if (!IsMenuStateCurrent(token))
      return false;
    if (token.projection && token.menu &&
        !ProjectionMatchesModel(*token.projection, token.menu.get())) {
      last_error_ =
          "Native C++ WinUI menu structure changed during menu-will-close; "
          "reinstall the menu after structural mutations";
      LOG(ERROR) << last_error_;
      ++menu_generation_;
      ClearMenuState();
      return false;
    }
    return true;
  }

  void ClearMenuState() {
    DetachObservedMenuPopup();
    ExitAccessKeyDisplayMode();
    active_submenu_.reset();
    root_view_->UnregisterAcceleratorsWithFocusManager();
    root_view_->SetExternalTopInset(0);
    root_view_->DeprecatedLayoutImmediately();
    visible_ = false;
    menu_height_dip_ = 0;
    menu_height_pixels_ = 0;
    menu_height_source_.clear();
    pending_pointer_event_flags_ = ui::EF_NONE;
    host_bounds_pixels_ = gfx::Rect();
    menu_model_.reset();
    if (projection_)
      projection_->DetachHandlers();
    projection_.reset();
    if (source_) {
      source_.Content(nullptr);
      site_bridge_.Hide();
    }
    if (container_window_)
      ::ShowWindow(container_window_, SW_HIDE);
    if (xaml_host_window_)
      ::ShowWindow(xaml_host_window_, SW_HIDE);
  }

  bool ClearMenuForGeneration(uint64_t generation) {
    DetachObservedMenuPopup();
    if (!CloseActiveSubmenu() || !IsGenerationCurrent(generation))
      return false;
    ClearMenuState();
    return true;
  }

  void FailClosedClearMenu() {
    const uint64_t generation = ++menu_generation_;
    ClearMenuForGeneration(generation);
  }

  void BeginSubmenu(size_t top_index) {
    if (!menu_model_ || !projection_ ||
        top_index >= projection_->headers.size()) {
      return;
    }

    const MenuStateToken token = CaptureMenuState();
    ElectronMenuModel* submenu_model =
        menu_model_->GetSubmenuModelAt(top_index);
    if (!submenu_model)
      return;
    auto submenu = submenu_model->GetWeakPtr();
    if (active_submenu_.get() == submenu.get()) {
      if (!ProjectionMatchesModel(*projection_, menu_model_.get())) {
        last_error_ =
            "Native C++ WinUI menu structure changed while a submenu was "
            "open; reinstall the menu after structural mutations";
        LOG(ERROR) << last_error_;
        FailClosedClearMenu();
        return;
      }
      RefreshProjection(*projection_, menu_model_.get());
      return;
    }
    if (!CloseActiveSubmenu() || !IsMenuStateCurrent(token))
      return;
    submenu->MenuWillShow();
    if (!submenu || !IsMenuStateCurrent(token))
      return;
    if (!ProjectionMatchesModel(*projection_, menu_model_.get())) {
      last_error_ =
          "Native C++ WinUI menu structure changed during menu-will-show; "
          "reinstall the menu after structural mutations";
      LOG(ERROR) << last_error_;
      FailClosedClearMenu();
      return;
    }
    active_submenu_ = submenu;
    RefreshProjection(*projection_, menu_model_.get());
  }

  bool CanInvokeMenuItem(const base::WeakPtr<ElectronMenuModel>& submenu,
                         size_t item_index,
                         InvocationSource source) const {
    if (!submenu || item_index >= submenu->GetItemCount() ||
        submenu->GetTypeAt(item_index) != ElectronMenuModel::TYPE_COMMAND ||
        !submenu->IsEnabledAt(item_index)) {
      return false;
    }
    if (source == InvocationSource::kMenu)
      return submenu->IsVisibleAt(item_index);
    return submenu->ShouldRegisterAcceleratorAt(item_index) &&
           (submenu->IsVisibleAt(item_index) ||
            submenu->WorksWhenHiddenAt(item_index));
  }

  bool InvokeMenuItem(base::WeakPtr<ElectronMenuModel> submenu,
                      size_t item_index,
                      int event_flags,
                      InvocationSource source) {
    if (!CanInvokeMenuItem(submenu, item_index, source))
      return false;

    const MenuStateToken token = CaptureMenuState();
    if (!CloseActiveSubmenu() || !IsMenuStateCurrent(token) ||
        !CanInvokeMenuItem(submenu, item_index, source)) {
      return false;
    }
    submenu->ActivatedAt(item_index, event_flags);
    if (!IsMenuStateCurrent(token))
      return true;
    const uint64_t generation = token.generation;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
               uint64_t generation) {
              if (weak && weak->IsGenerationCurrent(generation))
                weak->RestoreContentFocus();
            },
            weak_factory_.GetWeakPtr(), generation));
    return true;
  }

  void RecordPointerEventFlags() {
    pending_pointer_event_flags_ = ui::EF_LEFT_MOUSE_BUTTON;
    if ((::GetKeyState(VK_SHIFT) & 0x8000) != 0)
      pending_pointer_event_flags_ |= ui::EF_SHIFT_DOWN;
    if ((::GetKeyState(VK_CONTROL) & 0x8000) != 0)
      pending_pointer_event_flags_ |= ui::EF_CONTROL_DOWN;
    if ((::GetKeyState(VK_MENU) & 0x8000) != 0)
      pending_pointer_event_flags_ |= ui::EF_ALT_DOWN;
  }

  int ConsumePointerEventFlags() {
    const int flags = pending_pointer_event_flags_;
    pending_pointer_event_flags_ = ui::EF_NONE;
    return flags;
  }

  bool FocusFirstHeader(bool open) {
    if (!projection_)
      return false;
    for (size_t index = 0; index < projection_->headers.size(); ++index) {
      const auto& header = projection_->headers[index];
      if (!header.visible || !header.enabled)
        continue;
      FocusHeader(index, open);
      return true;
    }
    return false;
  }

  bool IsFocusWithinXamlHost(HWND focused) const {
    if (!focused)
      return false;
    if (focused == container_window_ || focused == xaml_host_window_ ||
        (container_window_ && ::IsChild(container_window_, focused))) {
      return true;
    }

    if (::GetAncestor(focused, GA_ROOTOWNER) !=
        window_->GetAcceleratedWidget()) {
      return false;
    }
    wchar_t title[64] = {};
    ::GetWindowTextW(focused, title,
                     static_cast<int>(sizeof(title) / sizeof(title[0])));
    return std::wstring_view(title) == L"PopupHost";
  }

  void CaptureContentFocus() {
    focus_restore_requested_ = false;
    root_view_->CaptureFocusForExternalMenu();
    const HWND focused = ::GetFocus();
    if (!focused || IsFocusWithinXamlHost(focused))
      return;
    if (::GetAncestor(focused, GA_ROOT) == window_->GetAcceleratedWidget())
      last_focus_hwnd_ = focused;
  }

  void FocusHeader(size_t index, bool open) {
    if (!projection_ || projection_->headers.empty())
      return;
    index = std::min(index, projection_->headers.size() - 1);
    auto& header = projection_->headers[index];
    if (!header.visible || !header.enabled)
      return;

    CaptureContentFocus();
    if (!header.control.Focus(FocusState::Keyboard))
      return;
    if (!open)
      return;

    const uint64_t generation = menu_generation_;
    BeginSubmenu(index);
    if (!IsGenerationCurrent(generation))
      return;
    base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
               uint64_t generation, size_t header_index) {
              if (!weak || !weak->IsGenerationCurrent(generation) ||
                  !weak->projection_ ||
                  header_index >= weak->projection_->headers.size()) {
                return;
              }
              auto& header = weak->projection_->headers[header_index];
              if (!header.visible || !header.enabled ||
                  !header.control.Focus(FocusState::Keyboard)) {
                return;
              }
              if (HWND xaml_focus = ::GetFocus()) {
                ::PostMessageW(xaml_focus, WM_KEYDOWN, VK_DOWN, 1);
                ::PostMessageW(xaml_focus, WM_KEYUP, VK_DOWN, 1);
              }
              weak->SchedulePopupObservation();
            },
            weak_factory_.GetWeakPtr(), generation, index),
        base::Milliseconds(50));
  }

  void FocusContentNow() {
    if (destroyed_)
      return;
    window_->Focus(true);
    if (window_->GetAcceleratedWidget())
      ::SetFocus(window_->GetAcceleratedWidget());
    root_view_->RestoreFocus();
    if (last_focus_hwnd_ && ::IsWindow(last_focus_hwnd_)) {
      const HWND target = last_focus_hwnd_;
      last_focus_hwnd_ = nullptr;
      ::SetFocus(target);
      if (target != window_->GetAcceleratedWidget() &&
          !IsFocusWithinXamlHost(::GetFocus())) {
        focus_restore_requested_ = false;
        return;
      }
    }

    if (auto* view = window_->primary_web_contents_view()) {
      if (views::View* contents_view = view->GetContentsView())
        contents_view->RequestFocus();
      if (auto* inspectable = view->inspectable_web_contents()) {
        if (auto* web_contents = inspectable->GetWebContents()) {
          web_contents->Focus();
          focus_restore_requested_ = false;
          return;
        }
      }
    }
    if (!IsFocusWithinXamlHost(::GetFocus()))
      focus_restore_requested_ = false;
  }

  void RestoreContentFocus() {
    const MenuStateToken token = CaptureMenuState();
    focus_restore_requested_ = true;
    ExitAccessKeyDisplayMode();
    if (!CloseActiveSubmenu() || !IsMenuStateCurrent(token))
      return;
    if (auto_hide_ && visible_)
      SetVisible(false);
    if (!IsMenuStateCurrent(token))
      return;
    FocusContentNow();
    for (const base::TimeDelta delay :
         {base::Milliseconds(50), base::Milliseconds(150),
          base::Milliseconds(300)}) {
      base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(
              [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
                 uint64_t generation) {
                if (!weak || !weak->IsGenerationCurrent(generation) ||
                    !weak->window_->IsFocused()) {
                  return;
                }
                const HWND focused = ::GetFocus();
                if (!focused ||
                    focused == weak->window_->GetAcceleratedWidget() ||
                    weak->IsFocusWithinXamlHost(focused)) {
                  weak->FocusContentNow();
                }
              },
              weak_factory_.GetWeakPtr(), token.generation),
          delay);
    }
  }

  void OnHeaderGotFocus(size_t top_index) {
    if (!focus_restore_requested_) {
      if (active_submenu_) {
        BeginSubmenu(top_index);
        SchedulePopupObservation();
      }
      return;
    }
    focus_restore_requested_ = false;
    const uint64_t generation = menu_generation_;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
               uint64_t generation) {
              if (weak && weak->IsGenerationCurrent(generation))
                weak->FocusContentNow();
            },
            weak_factory_.GetWeakPtr(), generation));
  }

  bool ContainsMenuFlyoutPresenter(const DependencyObject& object,
                                   int depth = 0) const {
    if (!object || depth > 8)
      return false;
    if (object.try_as<MenuFlyoutPresenter>())
      return true;
    const int child_count = VisualTreeHelper::GetChildrenCount(object);
    for (int index = 0; index < child_count; ++index) {
      if (ContainsMenuFlyoutPresenter(VisualTreeHelper::GetChild(object, index),
                                      depth + 1)) {
        return true;
      }
    }
    return false;
  }

  void SchedulePopupObservation() {
    const uint64_t generation = menu_generation_;
    for (const base::TimeDelta delay :
         {base::Milliseconds(0), base::Milliseconds(25),
          base::Milliseconds(100)}) {
      base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(
              [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
                 uint64_t generation) {
                if (weak && weak->IsGenerationCurrent(generation))
                  weak->ObserveOpenMenuPopup();
              },
              weak_factory_.GetWeakPtr(), generation),
          delay);
    }
  }

  void ObserveOpenMenuPopup() noexcept {
    try {
      if (!projection_ || !projection_->menu_bar.XamlRoot())
        return;
      for (const Popup& popup : VisualTreeHelper::GetOpenPopupsForXamlRoot(
               projection_->menu_bar.XamlRoot())) {
        if (!popup.IsOpen() || !ContainsMenuFlyoutPresenter(popup.Child())) {
          continue;
        }
        if (observed_menu_popup_ &&
            winrt::get_abi(observed_menu_popup_) == winrt::get_abi(popup)) {
          return;
        }
        DetachObservedMenuPopup();
        observed_menu_popup_ = popup;
        observed_menu_popup_closed_token_ = popup.Closed(
            [weak = weak_factory_.GetWeakPtr()](
                const winrt::Windows::Foundation::IInspectable& sender,
                const winrt::Windows::Foundation::IInspectable&) {
              if (weak)
                weak->OnObservedMenuPopupClosed(sender.try_as<Popup>());
            });
        return;
      }
    } catch (const winrt::hresult_error& exception) {
      last_error_ = WinrtErrorMessage("Native C++ WinUI menu popup observation",
                                      exception);
      LOG(ERROR) << last_error_;
    } catch (...) {
      last_error_ = "Native C++ WinUI menu popup observation failed";
      LOG(ERROR) << last_error_;
    }
  }

  void OnObservedMenuPopupClosed(const Popup& popup) {
    if (!observed_menu_popup_ ||
        (popup &&
         winrt::get_abi(observed_menu_popup_) != winrt::get_abi(popup))) {
      return;
    }
    const uint64_t generation = menu_generation_;
    DetachObservedMenuPopup();
    base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<NativeCppWinUiApplicationMenuRenderer> weak,
               uint64_t generation) {
              if (!weak || !weak->IsGenerationCurrent(generation))
                return;
              weak->ObserveOpenMenuPopup();
              if (weak->observed_menu_popup_)
                return;
              if (!weak->CloseActiveSubmenu() ||
                  !weak->IsGenerationCurrent(generation)) {
                return;
              }
              if (weak->window_->IsFocused())
                weak->RestoreContentFocus();
            },
            weak_factory_.GetWeakPtr(), generation),
        base::Milliseconds(25));
  }

  void DetachObservedMenuPopup() noexcept {
    try {
      if (observed_menu_popup_ &&
          observed_menu_popup_closed_token_.value != 0) {
        observed_menu_popup_.Closed(observed_menu_popup_closed_token_);
      }
    } catch (...) {
    }
    observed_menu_popup_closed_token_ = {};
    observed_menu_popup_ = nullptr;
  }

  void ApplyTheme(Projection* target = nullptr) noexcept {
    try {
      if (!target)
        target = projection_.get();
      if (!target)
        return;
      const ui::NativeTheme* theme = ui::NativeTheme::GetInstanceForNativeUi();
      ElementTheme element_theme = ElementTheme::Light;
      if (theme->forced_colors() != ui::ColorProviderKey::ForcedColors::kNone) {
        element_theme = ElementTheme::Default;
      } else if (theme->preferred_color_scheme() ==
                 ui::NativeTheme::PreferredColorScheme::kDark) {
        element_theme = ElementTheme::Dark;
      }
      target->root.RequestedTheme(element_theme);
      target->menu_bar.RequestedTheme(element_theme);
    } catch (const winrt::hresult_error& exception) {
      last_error_ =
          WinrtErrorMessage("Native C++ WinUI menu theme update", exception);
      LOG(ERROR) << last_error_;
    } catch (...) {
      last_error_ = "Native C++ WinUI menu theme update failed";
      LOG(ERROR) << last_error_;
    }
  }

  raw_ptr<NativeWindowViews> window_;
  raw_ptr<RootView> root_view_;
  DesktopWindowXamlSource source_{nullptr};
  DesktopChildSiteBridge site_bridge_{nullptr};
  winrt::event_token take_focus_token_{};
  Popup observed_menu_popup_{nullptr};
  winrt::event_token observed_menu_popup_closed_token_{};
  std::unique_ptr<Projection> projection_;
  base::WeakPtr<ElectronMenuModel> menu_model_;
  base::WeakPtr<ElectronMenuModel> active_submenu_;
  HWND last_focus_hwnd_ = nullptr;
  HWND container_window_ = nullptr;
  HWND xaml_host_window_ = nullptr;
  gfx::Rect host_bounds_pixels_;
  std::string menu_height_source_;
  std::string last_error_;
  int menu_height_dip_ = 0;
  int menu_height_pixels_ = 0;
  uint64_t menu_generation_ = 0;
  bool host_initialized_ = false;
  bool theme_observing_ = false;
  bool auto_hide_ = false;
  bool visible_ = false;
  bool alt_pressed_ = false;
  bool focus_restore_requested_ = false;
  int pending_pointer_event_flags_ = ui::EF_NONE;
  bool destroyed_ = false;
  base::WeakPtrFactory<NativeCppWinUiApplicationMenuRenderer> weak_factory_{
      this};
};

}  // namespace

std::unique_ptr<WindowsApplicationMenuRenderer>
CreateNativeCppWinUiApplicationMenuRenderer(NativeWindowViews* window,
                                            RootView* root_view,
                                            std::string* error) noexcept {
  try {
    return std::make_unique<NativeCppWinUiApplicationMenuRenderer>(window,
                                                                   root_view);
  } catch (const std::exception& exception) {
    *error = base::StringPrintf(
        "Unable to create the native C++ WinUI menu renderer: %s",
        exception.what());
  } catch (...) {
    *error = "Unable to create the native C++ WinUI menu renderer";
  }
  return nullptr;
}

void ShutdownNativeCppWinUiApplicationMenuRuntime() noexcept {
  GetRuntime().Shutdown();
}

}  // namespace electron
