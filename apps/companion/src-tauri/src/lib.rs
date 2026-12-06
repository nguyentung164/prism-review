#[cfg(target_os = "ios")]
use tauri::Manager;
use tauri::window::Color;

#[cfg(target_os = "ios")]
fn apply_ios_viewport_and_theme(window: &tauri::WebviewWindow, is_dark: bool) {
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{msg_send, sel};

    let _ = window.with_webview(move |platform_webview| {
        let wk_webview = platform_webview.inner().cast::<AnyObject>();
        let view_controller = platform_webview.view_controller().cast::<AnyObject>();
        if wk_webview.is_null() {
            return;
        }

        autoreleasepool(|_| unsafe {
            // 1. Disable UIScrollView automatic safe-area content inset adjustment so WKWebView
            //    spans 100% of the physical iPhone/iPad screen edge-to-edge (eliminates the ~93pt
            //    black bar under the Home Indicator while keeping CSS env(safe-area-inset-*) accurate).
            let scroll_view: *mut AnyObject = msg_send![wk_webview, scrollView];
            if !scroll_view.is_null() {
                // UIScrollViewContentInsetAdjustmentNever = 2
                let _: () = msg_send![scroll_view, setContentInsetAdjustmentBehavior: 2isize];
                let _: () =
                    msg_send![scroll_view, setAutomaticallyAdjustsScrollIndicatorInsets: false];
                let _: () = msg_send![scroll_view, setBounces: false];
            }

            // 2. Match every native UIKit/WebKit backdrop layer to our exact canvas color
            //    (#08090d Obsidian Dark / #f1f3f8 Apple Porcelain Light).
            let (r, g, b): (f64, f64, f64) = if is_dark {
                (8.0 / 255.0, 9.0 / 255.0, 13.0 / 255.0)
            } else {
                (241.0 / 255.0, 243.0 / 255.0, 248.0 / 255.0)
            };

            let color: *mut AnyObject = if let Some(uicolor_cls) = AnyClass::get(c"UIColor") {
                msg_send![uicolor_cls, colorWithRed: r, green: g, blue: b, alpha: 1.0f64]
            } else {
                std::ptr::null_mut()
            };

            if !color.is_null() {
                let _: () = msg_send![wk_webview, setOpaque: false];
                let _: () = msg_send![wk_webview, setBackgroundColor: color];
                let has_under_page: bool =
                    msg_send![wk_webview, respondsToSelector: sel!(setUnderPageBackgroundColor:)];
                if has_under_page {
                    let _: () = msg_send![wk_webview, setUnderPageBackgroundColor: color];
                }
                if !scroll_view.is_null() {
                    let _: () = msg_send![scroll_view, setBackgroundColor: color];
                }
                let superview: *mut AnyObject = msg_send![wk_webview, superview];
                if !superview.is_null() {
                    let _: () = msg_send![superview, setBackgroundColor: color];
                }
            }

            // 3. Sync UIUserInterfaceStyle (Dark = 2, Light = 1) + full-bleed extended layout
            //    so the iOS Status Bar and Home Indicator always stay crisp in both themes.
            let ui_style: isize = if is_dark { 2 } else { 1 };
            let ui_window: *mut AnyObject = msg_send![wk_webview, window];
            if !ui_window.is_null() {
                if !color.is_null() {
                    let _: () = msg_send![ui_window, setBackgroundColor: color];
                }
                let _: () = msg_send![ui_window, setOverrideUserInterfaceStyle: ui_style];
            }

            if !view_controller.is_null() {
                if !color.is_null() {
                    let vc_view: *mut AnyObject = msg_send![view_controller, view];
                    if !vc_view.is_null() {
                        let _: () = msg_send![vc_view, setBackgroundColor: color];
                    }
                }
                // UIRectEdgeAll = 15 (top | left | bottom | right)
                let _: () = msg_send![view_controller, setEdgesForExtendedLayout: 15usize];
                let _: () = msg_send![view_controller, setExtendedLayoutIncludesOpaqueBars: true];
                let _: () = msg_send![view_controller, setOverrideUserInterfaceStyle: ui_style];
                let _: () = msg_send![view_controller, setNeedsStatusBarAppearanceUpdate];
            }
        });
    });
}

#[tauri::command]
fn get_companion_runtime_info(app: tauri::AppHandle) -> serde_json::Value {
    serde_json::json!({
        "appVersion": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "mobile": cfg!(mobile)
    })
}

#[tauri::command]
fn sync_ios_appearance(window: tauri::WebviewWindow, is_dark: bool) {
    let color = if is_dark {
        Color(8, 9, 13, 255)
    } else {
        Color(241, 243, 248, 255)
    };
    let _ = window.set_background_color(Some(color));

    #[cfg(target_os = "ios")]
    apply_ios_viewport_and_theme(&window, is_dark);
}

#[tauri::command]
fn trigger_ios_haptic(window: tauri::WebviewWindow, style: String) {
    #[cfg(target_os = "ios")]
    {
        use objc2::msg_send;
        use objc2::rc::autoreleasepool;
        use objc2::runtime::{AnyClass, AnyObject};

        let _ = window.with_webview(move |_| {
            autoreleasepool(|_| unsafe {
                match style.as_str() {
                    "selection" => {
                        if let Some(cls) = AnyClass::get(c"UISelectionFeedbackGenerator") {
                            let alloc_obj: *mut AnyObject = msg_send![cls, alloc];
                            if !alloc_obj.is_null() {
                                let generator: *mut AnyObject = msg_send![alloc_obj, init];
                                if !generator.is_null() {
                                    let _: () = msg_send![generator, prepare];
                                    let _: () = msg_send![generator, selectionChanged];
                                    let _: () = msg_send![generator, release];
                                }
                            }
                        }
                    }
                    "success" | "warning" | "error" => {
                        if let Some(cls) = AnyClass::get(c"UINotificationFeedbackGenerator") {
                            // UINotificationFeedbackType: Success = 0, Warning = 1, Error = 2
                            let feedback_type: isize = match style.as_str() {
                                "success" => 0,
                                "warning" => 1,
                                _ => 2,
                            };
                            let alloc_obj: *mut AnyObject = msg_send![cls, alloc];
                            if !alloc_obj.is_null() {
                                let generator: *mut AnyObject = msg_send![alloc_obj, init];
                                if !generator.is_null() {
                                    let _: () = msg_send![generator, prepare];
                                    let _: () =
                                        msg_send![generator, notificationOccurred: feedback_type];
                                    let _: () = msg_send![generator, release];
                                }
                            }
                        }
                    }
                    impact => {
                        if let Some(cls) = AnyClass::get(c"UIImpactFeedbackGenerator") {
                            // UIImpactFeedbackStyle: Light = 0, Medium = 1, Heavy = 2
                            let impact_style: isize = match impact {
                                "light" => 0,
                                "medium" => 1,
                                "heavy" => 2,
                                _ => 0,
                            };
                            let alloc_obj: *mut AnyObject = msg_send![cls, alloc];
                            if !alloc_obj.is_null() {
                                let generator: *mut AnyObject =
                                    msg_send![alloc_obj, initWithStyle: impact_style];
                                if !generator.is_null() {
                                    let _: () = msg_send![generator, prepare];
                                    let _: () = msg_send![generator, impactOccurred];
                                    let _: () = msg_send![generator, release];
                                }
                            }
                        }
                    }
                }
            });
        });
    }

    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&window, &style);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|_app| {
            #[cfg(target_os = "ios")]
            if let Some(window) = _app.get_webview_window("main") {
                apply_ios_viewport_and_theme(&window, true);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_companion_runtime_info,
            sync_ios_appearance,
            trigger_ios_haptic
        ])
        .run(tauri::generate_context!())
        .expect("error while running PrismReview Companion Tauri application");
}
