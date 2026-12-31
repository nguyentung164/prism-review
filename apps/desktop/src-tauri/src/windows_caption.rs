//! Extend the WebView into the Windows caption while leaving DWM in charge of its buttons.
use std::sync::atomic::{AtomicU32, Ordering};

use tauri::Manager;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::{
        Dwm::{DwmDefWindowProc, DwmExtendFrameIntoClientArea},
        Gdi::{
            CombineRgn, CreateRectRgn, DeleteObject, FillRect, GetStockObject, SetWindowRgn,
            BLACK_BRUSH, HDC, RGN_DIFF,
        },
    },
    UI::{
        Controls::MARGINS,
        HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetClientRect, GetWindowLongW, SetWindowPos, GWL_STYLE, NCCALCSIZE_PARAMS,
            SIZE_MINIMIZED, SM_CYCAPTION, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_NOZORDER, WM_ACTIVATE, WM_DPICHANGED, WM_DWMCOMPOSITIONCHANGED, WM_ERASEBKGND,
            WM_NCCALCSIZE, WM_NCDESTROY, WM_SIZE, WS_CAPTION,
        },
    },
};

const TOOLBAR_HEIGHT: i32 = 40;
// The standard Windows caption occupies about 138 DIPs. Allow for the frame and spacing.
const CAPTION_WIDTH: i32 = 152;
const SUBCLASS_ID: usize = 1;
pub static INLINE_CAPTION_WIDTH: AtomicU32 = AtomicU32::new(0);

pub fn install(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as HWND;
    // The controller's parent is Wry's child HWND, which otherwise covers the entire client area.
    let _ = window.with_webview(move |webview| {
        let mut child = Default::default();
        unsafe {
            if webview.controller().ParentWindow(&mut child).is_err() {
                return;
            }
            let child = child.0 as HWND;
            if child == 0 || child == hwnd || !extend_caption(hwnd) {
                return;
            }
            if SetWindowSubclass(hwnd, Some(caption_proc), SUBCLASS_ID, child as usize) == 0 {
                clear_extension(hwnd);
                return;
            }
            if !update_frame(hwnd) || !clip_webview(hwnd, child) {
                RemoveWindowSubclass(hwnd, Some(caption_proc), SUBCLASS_ID);
                SetWindowRgn(child, 0, 1);
                clear_extension(hwnd);
                update_frame(hwnd);
                return;
            }
            INLINE_CAPTION_WIDTH.store(CAPTION_WIDTH as u32, Ordering::Relaxed);
        }
    });
}

unsafe fn scale(hwnd: HWND, dip: i32) -> i32 {
    let dpi = GetDpiForWindow(hwnd);
    let dpi = if dpi == 0 { 96 } else { dpi as i32 };
    (dip * dpi + 95) / 96
}

unsafe fn has_caption(hwnd: HWND) -> bool {
    GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_CAPTION == WS_CAPTION
}

unsafe fn extend_caption(hwnd: HWND) -> bool {
    let margins = MARGINS {
        cxLeftWidth: 0,
        cxRightWidth: 0,
        cyTopHeight: if has_caption(hwnd) {
            scale(hwnd, TOOLBAR_HEIGHT)
        } else {
            0
        },
        cyBottomHeight: 0,
    };
    DwmExtendFrameIntoClientArea(hwnd, &margins) >= 0
}

unsafe fn clear_extension(hwnd: HWND) {
    let margins = MARGINS {
        cxLeftWidth: 0,
        cxRightWidth: 0,
        cyTopHeight: 0,
        cyBottomHeight: 0,
    };
    DwmExtendFrameIntoClientArea(hwnd, &margins);
}

unsafe fn update_frame(hwnd: HWND) -> bool {
    SetWindowPos(
        hwnd,
        0,
        0,
        0,
        0,
        0,
        SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
    ) != 0
}

unsafe fn clip_webview(hwnd: HWND, child: HWND) -> bool {
    if !has_caption(hwnd) {
        // Fullscreen removes the native caption and uses the full WebView.
        SetWindowRgn(child, 0, 1);
        return true;
    }

    let mut rect: RECT = std::mem::zeroed();
    if GetClientRect(hwnd, &mut rect) == 0 {
        return false;
    }
    let region = CreateRectRgn(0, 0, rect.right, rect.bottom);
    let caption = CreateRectRgn(
        (rect.right - scale(hwnd, CAPTION_WIDTH)).max(0),
        0,
        rect.right,
        scale(hwnd, TOOLBAR_HEIGHT).min(rect.bottom),
    );
    if region == 0 || caption == 0 {
        if region != 0 {
            DeleteObject(region);
        }
        if caption != 0 {
            DeleteObject(caption);
        }
        return false;
    }
    let clipped = CombineRgn(region, region, caption, RGN_DIFF) != 0;
    DeleteObject(caption);
    // SetWindowRgn takes ownership only on success.
    if clipped && SetWindowRgn(child, region, 1) != 0 {
        return true;
    }
    DeleteObject(region);
    false
}

unsafe extern "system" fn caption_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    child: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(caption_proc), id);
        INLINE_CAPTION_WIDTH.store(0, Ordering::Relaxed);
        return DefSubclassProc(hwnd, message, wparam, lparam);
    }
    // Give Windows first refusal on caption hit tests, clicks, hover, and mouse leave.
    if message == WM_ACTIVATE {
        extend_caption(hwnd);
    }
    let mut result = 0;
    if DwmDefWindowProc(hwnd, message, wparam, lparam, &mut result) != 0 {
        return result;
    }

    if message == WM_NCCALCSIZE && lparam != 0 && has_caption(hwnd) {
        let client = if wparam == 0 {
            lparam as *mut RECT
        } else {
            (lparam as *mut NCCALCSIZE_PARAMS).cast::<RECT>()
        };
        let outer_top = (*client).top;
        DefSubclassProc(hwnd, message, wparam, lparam);
        // Preserve Windows' resize borders and maximized work area. Reclaim only the caption.
        let caption_height = GetSystemMetricsForDpi(SM_CYCAPTION, GetDpiForWindow(hwnd));
        (*client).top = ((*client).top - caption_height).max(outer_top);
        return 0;
    }

    if message == WM_ERASEBKGND && has_caption(hwnd) {
        // A zero-alpha background lets DWM render the extended frame in the exposed strip.
        let mut client: RECT = std::mem::zeroed();
        if GetClientRect(hwnd, &mut client) != 0 {
            FillRect(wparam as HDC, &client, GetStockObject(BLACK_BRUSH));
            return 1;
        }
    }

    let result = DefSubclassProc(hwnd, message, wparam, lparam);
    match message {
        WM_DPICHANGED | WM_DWMCOMPOSITIONCHANGED => {
            extend_caption(hwnd);
            clip_webview(hwnd, child as HWND);
        }
        WM_SIZE if wparam != SIZE_MINIMIZED as usize => {
            extend_caption(hwnd);
            clip_webview(hwnd, child as HWND);
        }
        _ => {}
    }
    result
}
