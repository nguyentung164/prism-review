use std::collections::HashSet;
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const ENGINE_HOST: &str = "127.0.0.1";
const ENGINE_PORT: u16 = 47891;
const ENGINE_URL: &str = "http://127.0.0.1:47891";
const TRAY_ID: &str = "prism-autopilot-tray";
const TRAY_MENU_OPEN_COCKPIT: &str = "tray_open_cockpit";
const TRAY_MENU_POLL_NOW: &str = "tray_poll_now";
const TRAY_MENU_OPEN_AUTOPILOT: &str = "tray_open_autopilot";
const TRAY_MENU_QUIT: &str = "tray_quit";
const TRAY_POLL_INTERVAL_SECS: u64 = 30;
const HTTP_RESPONSE_MAX_BYTES: usize = 1024 * 1024;
const ENGINE_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

struct EngineProcessState {
    child: Mutex<Option<Child>>,
}

struct EngineAuthState {
    token: Mutex<Option<String>>,
    source: Mutex<String>,
}

struct LaunchArgsState {
    initial_target: Mutex<Option<serde_json::Value>>,
}

struct AutopilotPollerState {
    stop_flag: Arc<AtomicBool>,
    poll_in_flight: Arc<AtomicBool>,
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn generate_engine_token() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::getrandom(&mut bytes).is_ok() {
        let mut out = String::with_capacity(64);
        for b in bytes {
            out.push_str(&format!("{:02x}", b));
        }
        return out;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{:032x}{:08x}", nanos, std::process::id())
}

fn engine_log_path() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = user_home_dir() {
            return home.join("Library/Logs/PrismReview/engine.log");
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            if !base.as_os_str().is_empty() {
                return base.join("PrismReview").join("logs").join("engine.log");
            }
        }
        if let Some(home) = user_home_dir() {
            return home.join(".prismreview").join("logs").join("engine.log");
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg_state) = env::var_os("XDG_STATE_HOME") {
            let base = PathBuf::from(xdg_state);
            if !base.as_os_str().is_empty() {
                return base.join("prismreview").join("engine.log");
            }
        }
        if let Some(home) = user_home_dir() {
            return home.join(".local/state/prismreview/engine.log");
        }
    }

    env::temp_dir().join("prismreview-engine.log")
}

fn normalize_local_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", stripped));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn append_engine_log_line(line: &str) {
    let log_path = engine_log_path();
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(file, "[PrismReview Host {}] {}", current_iso_timestamp(), line);
    }
}

fn open_engine_log_file() -> Option<File> {
    let log_path = engine_log_path();
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > ENGINE_LOG_MAX_BYTES {
            let _ = fs::write(&log_path, b"");
        }
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok()?;
    let _ = writeln!(
        file,
        "\n--- [PrismReview Engine Session Start: {}] ---",
        current_iso_timestamp()
    );
    Some(file)
}

fn read_engine_log_tail(max_lines: usize) -> String {
    let log_path = engine_log_path();
    let Ok(content) = fs::read_to_string(&log_path) else {
        return String::new();
    };
    let lines: Vec<&str> = content.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n")
}

fn current_engine_token(app_handle: &tauri::AppHandle) -> Option<String> {
    app_handle
        .try_state::<EngineAuthState>()
        .and_then(|s| s.token.lock().ok().and_then(|g| g.clone()))
}

#[tauri::command]
fn get_engine_url() -> String {
    ENGINE_URL.to_string()
}

#[tauri::command]
fn get_engine_auth_token(state: tauri::State<'_, EngineAuthState>) -> Option<String> {
    state.token.lock().ok().and_then(|guard| guard.clone())
}

#[tauri::command]
fn get_diagnostics_report(
    app: tauri::AppHandle,
    auth_state: tauri::State<'_, EngineAuthState>,
    proc_state: tauri::State<'_, EngineProcessState>,
) -> serde_json::Value {
    let engine_source = auth_state
        .source
        .lock()
        .ok()
        .map(|g| g.clone())
        .unwrap_or_else(|| "unknown".to_string());
    let child_state = proc_state
        .child
        .lock()
        .ok()
        .map(|mut guard| match guard.as_mut() {
            None => "none".to_string(),
            Some(child) => match child.try_wait() {
                Ok(None) => format!("running(pid={})", child.id()),
                Ok(Some(status)) => format!("exited({})", status),
                Err(err) => format!("error({})", err),
            },
        })
        .unwrap_or_else(|| "unknown".to_string());
    serde_json::json!({
        "appVersion": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "engineUrl": ENGINE_URL,
        "engineReachable": is_engine_reachable(),
        "engineSource": engine_source,
        "engineChildState": child_state,
        "logPath": engine_log_path().to_string_lossy().to_string(),
        "logTail": read_engine_log_tail(120),
    })
}

#[tauri::command]
fn take_launch_args(state: tauri::State<'_, LaunchArgsState>) -> Option<serde_json::Value> {
    state.initial_target.lock().ok().and_then(|mut guard| guard.take())
}

#[tauri::command]
fn update_tray_badge(app: tauri::AppHandle, summary: String, badge: u32) -> Result<(), String> {
    apply_tray_badge(&app, &summary, badge)
}

fn apply_tray_badge(app: &tauri::AppHandle, summary: &str, badge: u32) -> Result<(), String> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };
    let tooltip = if summary.trim().is_empty() {
        "PrismReview · Sẵn sàng"
    } else {
        summary.trim()
    };
    tray.set_tooltip(Some(tooltip))
        .map_err(|err| format!("Failed to update tray tooltip: {}", err))?;

    #[cfg(target_os = "macos")]
    {
        let title = if badge > 0 {
            format!(" {}", badge)
        } else {
            String::new()
        };
        tray.set_title(Some(title.as_str()))
            .map_err(|err| format!("Failed to update tray title: {}", err))?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = badge;
    Ok(())
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let is_visible = window.is_visible().unwrap_or(false);
        let is_minimized = window.is_minimized().unwrap_or(false);
        let is_focused = window.is_focused().unwrap_or(false);
        if is_visible && !is_minimized && is_focused {
            let _ = window.hide();
        } else {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn decode_chunked_body(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let line_end = raw[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .map(|rel| pos + rel)?;
        let size_line = std::str::from_utf8(&raw[pos..line_end]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        let chunk_size = usize::from_str_radix(size_hex, 16).ok()?;
        pos = line_end + 2;
        if chunk_size == 0 {
            break;
        }
        if pos + chunk_size > raw.len() || out.len() + chunk_size > HTTP_RESPONSE_MAX_BYTES {
            return None;
        }
        out.extend_from_slice(&raw[pos..pos + chunk_size]);
        pos += chunk_size;
        if pos + 2 <= raw.len() && &raw[pos..pos + 2] == b"\r\n" {
            pos += 2;
        }
    }
    Some(out)
}

fn http_engine_request(
    method: &str,
    path: &str,
    timeout_secs: u64,
    auth_token: Option<&str>,
) -> Option<String> {
    let addr: SocketAddr = format!("{}:{}", ENGINE_HOST, ENGINE_PORT).parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
    let io_timeout = Some(Duration::from_secs(timeout_secs));
    let _ = stream.set_read_timeout(io_timeout);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

    let token_header = match auth_token {
        Some(t) if !t.trim().is_empty() => format!("X-Prism-Token: {}\r\n", t.trim()),
        _ => String::new(),
    };
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {ENGINE_HOST}:{ENGINE_PORT}\r\n{token_header}Accept: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;

    let mut response = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if response.len() + n > HTTP_RESPONSE_MAX_BYTES {
                    return None;
                }
                response.extend_from_slice(&buf[..n]);
            }
            Err(ref err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }

    let header_end = response.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header_str = std::str::from_utf8(&response[..header_end]).ok()?;
    let status_line = header_str.lines().next()?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())?;
    if !(200..300).contains(&status_code) {
        return None;
    }

    let body_slice = &response[header_end + 4..];
    let is_chunked = header_str.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });

    if is_chunked {
        let decoded = decode_chunked_body(body_slice)?;
        String::from_utf8(decoded).ok()
    } else {
        String::from_utf8(body_slice.to_vec()).ok()
    }
}

fn sync_tray_from_engine(app_handle: &tauri::AppHandle) {
    let token = current_engine_token(app_handle);
    let Some(body) = http_engine_request("GET", "/api/autopilot/status", 5, token.as_deref())
    else {
        return;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) else {
        return;
    };

    let summary = json
        .get("traySummary")
        .and_then(|v| v.as_str())
        .unwrap_or("PrismReview · Sẵn sàng");
    let badge = json
        .get("badgeCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        .min(u32::MAX as u64) as u32;

    let _ = apply_tray_badge(app_handle, summary, badge);
}

fn start_autopilot_tray_poller(app_handle: tauri::AppHandle, stop_flag: Arc<AtomicBool>) {
    let _ = thread::Builder::new()
        .name("prism-autopilot-tray-poller".to_string())
        .spawn(move || {
            // Give the embedded Engine server a brief head start on launch
            for _ in 0..5 {
                if stop_flag.load(Ordering::Relaxed) {
                    return;
                }
                thread::sleep(Duration::from_secs(1));
            }

            while !stop_flag.load(Ordering::Relaxed) {
                sync_tray_from_engine(&app_handle);

                for _ in 0..TRAY_POLL_INTERVAL_SECS {
                    if stop_flag.load(Ordering::Relaxed) {
                        return;
                    }
                    thread::sleep(Duration::from_secs(1));
                }
            }
        });
}

fn setup_autopilot_tray(app: &tauri::App) -> tauri::Result<()> {
    let open_cockpit = MenuItem::with_id(
        app,
        TRAY_MENU_OPEN_COCKPIT,
        "Mở PrismReview Cockpit",
        true,
        None::<&str>,
    )?;
    let poll_now = MenuItem::with_id(
        app,
        TRAY_MENU_POLL_NOW,
        "Quét ngay (Autopilot Poll)",
        true,
        None::<&str>,
    )?;
    let open_autopilot = MenuItem::with_id(
        app,
        TRAY_MENU_OPEN_AUTOPILOT,
        "Mở Cài đặt Autopilot",
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(
        app,
        TRAY_MENU_QUIT,
        "Thoát PrismReview",
        true,
        None::<&str>,
    )?;

    let menu = MenuBuilder::new(app)
        .item(&open_cockpit)
        .item(&poll_now)
        .item(&open_autopilot)
        .item(&separator)
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("PrismReview · Sẵn sàng")
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            TRAY_MENU_OPEN_COCKPIT => {
                focus_main_window(app_handle);
            }
            TRAY_MENU_POLL_NOW => {
                if let Some(poller) = app_handle.try_state::<AutopilotPollerState>() {
                    let in_flight = Arc::clone(&poller.poll_in_flight);
                    if in_flight
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::Relaxed)
                        .is_ok()
                    {
                        let handle = app_handle.clone();
                        let _ = thread::Builder::new()
                            .name("prism-autopilot-manual-poll".to_string())
                            .spawn(move || {
                                let token = current_engine_token(&handle);
                                let _ = http_engine_request(
                                    "POST",
                                    "/api/autopilot/poll",
                                    25,
                                    token.as_deref(),
                                );
                                sync_tray_from_engine(&handle);
                                in_flight.store(false, Ordering::SeqCst);
                            });
                    }
                }
            }
            TRAY_MENU_OPEN_AUTOPILOT => {
                focus_main_window(app_handle);
                let _ = app_handle.emit("prism://open-autopilot", ());
            }
            TRAY_MENU_QUIT => {
                if let Some(poller) = app_handle.try_state::<AutopilotPollerState>() {
                    poller.stop_flag.store(true, Ordering::Relaxed);
                }
                shutdown_engine_child(app_handle);
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => {
                toggle_main_window(tray.app_handle());
            }
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                focus_main_window(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

fn normalize_working_tree_mode(raw: &str) -> Option<String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "staged" => Some("staged".to_string()),
        "unstaged" => Some("unstaged".to_string()),
        "all" | "true" | "1" | "yes" => Some("all".to_string()),
        _ => None,
    }
}

fn current_iso_timestamp() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();

    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil-from-days algorithm (UTC)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

fn parse_initial_launch_args() -> Option<serde_json::Value> {
    let mut repo_path: Option<String> = env::var("PRISM_LAUNCH_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut pr_number: Option<u64> = env::var("PRISM_LAUNCH_PR")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok());
    let mut working_tree_mode: Option<String> = env::var("PRISM_LAUNCH_WORKING_TREE")
        .ok()
        .and_then(|s| normalize_working_tree_mode(&s));
    let mut base_ref: Option<String> = env::var("PRISM_LAUNCH_BASE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut head_ref: Option<String> = env::var("PRISM_LAUNCH_HEAD")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let args: Vec<String> = env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if let Some(val) = arg.strip_prefix("--repo=") {
            if !val.trim().is_empty() {
                repo_path = Some(val.trim().to_string());
            }
        } else if arg == "--repo" {
            if let Some(next) = args.get(i + 1) {
                if !next.starts_with("--") && !next.trim().is_empty() {
                    repo_path = Some(next.trim().to_string());
                    i += 1;
                }
            }
        } else if let Some(val) = arg.strip_prefix("--pr=") {
            if let Ok(num) = val.trim().parse::<u64>() {
                pr_number = Some(num);
            }
        } else if arg == "--pr" {
            if let Some(next) = args.get(i + 1) {
                if let Ok(num) = next.trim().parse::<u64>() {
                    pr_number = Some(num);
                    i += 1;
                }
            }
        } else if let Some(val) = arg.strip_prefix("--working-tree=") {
            if let Some(mode) = normalize_working_tree_mode(val) {
                working_tree_mode = Some(mode);
            }
        } else if arg == "--working-tree" {
            if let Some(next) = args.get(i + 1) {
                if let Some(mode) = normalize_working_tree_mode(next) {
                    working_tree_mode = Some(mode);
                    i += 1;
                } else {
                    working_tree_mode = Some("all".to_string());
                }
            } else {
                working_tree_mode = Some("all".to_string());
            }
        } else if arg == "--staged" {
            working_tree_mode = Some("staged".to_string());
        } else if arg == "--unstaged" {
            working_tree_mode = Some("unstaged".to_string());
        } else if let Some(val) = arg.strip_prefix("--base=") {
            if !val.trim().is_empty() {
                base_ref = Some(val.trim().to_string());
            }
        } else if arg == "--base" {
            if let Some(next) = args.get(i + 1) {
                if !next.starts_with("--") && !next.trim().is_empty() {
                    base_ref = Some(next.trim().to_string());
                    i += 1;
                }
            }
        } else if let Some(val) = arg.strip_prefix("--head=") {
            if !val.trim().is_empty() {
                head_ref = Some(val.trim().to_string());
            }
        } else if arg == "--head" {
            if let Some(next) = args.get(i + 1) {
                if !next.starts_with("--") && !next.trim().is_empty() {
                    head_ref = Some(next.trim().to_string());
                    i += 1;
                }
            }
        }
        i += 1;
    }

    let has_any = repo_path.is_some()
        || pr_number.is_some()
        || working_tree_mode.is_some()
        || base_ref.is_some()
        || head_ref.is_some();

    if !has_any {
        return None;
    }

    let resolved_repo = repo_path.or_else(|| {
        env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    })?;

    let mut obj = serde_json::Map::new();
    obj.insert("repoPath".to_string(), serde_json::Value::String(resolved_repo));
    if let Some(pr) = pr_number {
        obj.insert("prNumber".to_string(), serde_json::Value::Number(pr.into()));
    }
    if let Some(mode) = working_tree_mode {
        obj.insert("workingTreeMode".to_string(), serde_json::Value::String(mode));
    }
    if let Some(base) = base_ref {
        obj.insert("baseRef".to_string(), serde_json::Value::String(base));
    }
    if let Some(head) = head_ref {
        obj.insert("headRef".to_string(), serde_json::Value::String(head));
    }
    obj.insert(
        "createdAt".to_string(),
        serde_json::Value::String(current_iso_timestamp()),
    );

    Some(serde_json::Value::Object(obj))
}

fn engine_pid_path() -> PathBuf {
    engine_log_path().with_file_name("engine.pid")
}

fn write_engine_pid(pid: u32) {
    let path = engine_pid_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&path, pid.to_string());
}

fn clear_engine_pid() {
    let _ = fs::remove_file(engine_pid_path());
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExistingEngineState {
    None,
    OpenUnauthenticated,
    StaleTokenLocked,
}

fn is_engine_reachable() -> bool {
    let addr: SocketAddr = match format!("{}:{}", ENGINE_HOST, ENGINE_PORT).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn probe_existing_engine() -> ExistingEngineState {
    if !is_engine_reachable() {
        return ExistingEngineState::None;
    }
    let addr: SocketAddr = match format!("{}:{}", ENGINE_HOST, ENGINE_PORT).parse() {
        Ok(a) => a,
        Err(_) => return ExistingEngineState::None,
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return ExistingEngineState::None;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: {ENGINE_HOST}:{ENGINE_PORT}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return ExistingEngineState::StaleTokenLocked;
    }
    let mut buf = [0u8; 512];
    let n = match stream.read(&mut buf) {
        Ok(n) if n > 0 => n,
        _ => return ExistingEngineState::StaleTokenLocked,
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    let status_code = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok());

    match status_code {
        Some(200) => ExistingEngineState::OpenUnauthenticated,
        Some(401) | Some(403) => ExistingEngineState::StaleTokenLocked,
        _ => ExistingEngineState::OpenUnauthenticated,
    }
}

fn terminate_pid(pid: u32) {
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_background_command(&mut cmd);
        let _ = cmd.status();
    }
}

fn evict_stale_orphan_engine() {
    if let Ok(raw) = fs::read_to_string(engine_pid_path()) {
        if let Ok(pid) = raw.trim().parse::<u32>() {
            eprintln!("[PrismReview] Evicting stale orphaned engine PID {}", pid);
            terminate_pid(pid);
        }
    }

    // Fallback when upgrading from an older build without engine.pid
    #[cfg(unix)]
    {
        if is_engine_reachable() {
            let mut evicted_any = false;
            if let Ok(out) = Command::new("lsof")
                .args([
                    "-nP",
                    "-t",
                    &format!("-iTCP:{}", ENGINE_PORT),
                    "-sTCP:LISTEN",
                ])
                .output()
            {
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    if let Ok(pid) = line.trim().parse::<u32>() {
                        eprintln!(
                            "[PrismReview] Evicting stale listener PID {} on port {}",
                            pid, ENGINE_PORT
                        );
                        terminate_pid(pid);
                        evicted_any = true;
                    }
                }
            }
            // Linux minimal distros may omit `lsof`; try `ss -tlnp` as a lightweight fallback
            #[cfg(target_os = "linux")]
            if !evicted_any && is_engine_reachable() {
                if let Ok(out) = Command::new("ss").args(["-tlnp"]).output() {
                    let port_needle = format!(":{}", ENGINE_PORT);
                    let text = String::from_utf8_lossy(&out.stdout);
                    for line in text.lines() {
                        if !line.contains(&port_needle) {
                            continue;
                        }
                        for segment in line.split("pid=").skip(1) {
                            let digits: String = segment
                                .chars()
                                .take_while(|c| c.is_ascii_digit())
                                .collect();
                            if let Ok(pid) = digits.parse::<u32>() {
                                terminate_pid(pid);
                            }
                        }
                    }
                }
            }
            let _ = evicted_any;
        }
    }

    #[cfg(target_os = "windows")]
    {
        if is_engine_reachable() {
            let mut cmd = Command::new("netstat");
            cmd.args(["-ano", "-p", "tcp"]);
            configure_background_command(&mut cmd);
            if let Ok(out) = cmd.output() {
                let port_needle = format!(":{}", ENGINE_PORT);
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    let trimmed = line.trim();
                    if !trimmed.contains(&port_needle)
                        || !trimmed.to_ascii_uppercase().contains("LISTENING")
                    {
                        continue;
                    }
                    if let Some(pid_str) = trimmed.split_whitespace().last() {
                        if let Ok(pid) = pid_str.parse::<u32>() {
                            append_engine_log_line(&format!(
                                "Evicting stale Windows listener PID {} on port {}",
                                pid, ENGINE_PORT
                            ));
                            terminate_pid(pid);
                        }
                    }
                }
            }
        }
    }

    clear_engine_pid();

    // Wait up to 2.5s for the stale engine to release port 47891
    for _ in 0..25 {
        if !is_engine_reachable() {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(unix)]
fn parse_semver_tuple(dir_name: &str) -> (u64, u64, u64) {
    let stripped = dir_name
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V');
    let core = stripped.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let major = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    (major, minor, patch)
}

#[cfg(unix)]
fn collect_semver_node_bins(roots: &[(PathBuf, &str)]) -> Vec<PathBuf> {
    let mut candidates: Vec<((u64, u64, u64), PathBuf)> = Vec::new();
    for (root, suffix) in roots {
        if let Ok(entries) = std::fs::read_dir(root) {
            for entry in entries.flatten() {
                let path = entry.path();
                let bin_dir = path.join(suffix);
                if bin_dir.join("node").is_file() {
                    let version = entry
                        .file_name()
                        .to_str()
                        .map(parse_semver_tuple)
                        .unwrap_or((0, 0, 0));
                    candidates.push((version, bin_dir));
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    candidates.into_iter().map(|(_, p)| p).collect()
}

fn build_enriched_path() -> OsString {
    let mut entries: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_unique = |dir: PathBuf| {
        if dir.as_os_str().is_empty() {
            return;
        }
        let key = if cfg!(windows) {
            dir.to_string_lossy().to_ascii_lowercase()
        } else {
            dir.to_string_lossy().to_string()
        };
        if seen.insert(key) {
            entries.push(dir);
        }
    };

    // Preserve current PATH first (includes active fnm/nvm/volta shims when launched from shell)
    if let Some(existing) = env::var_os("PATH") {
        for part in env::split_paths(&existing) {
            push_unique(part);
        }
    }

    #[cfg(unix)]
    {
        if let Some(home_path) = user_home_dir() {
            push_unique(home_path.join(".local/bin"));
            push_unique(home_path.join(".volta/bin"));
            push_unique(home_path.join(".fnm/aliases/default/bin"));
            push_unique(home_path.join(".fnm/current/bin"));
            push_unique(home_path.join("Library/Application Support/fnm/aliases/default/bin"));
            push_unique(home_path.join(".local/share/fnm/aliases/default/bin"));
            push_unique(home_path.join(".nvm/current/bin"));
            push_unique(home_path.join(".cargo/bin"));
            push_unique(home_path.join(".npm-global/bin"));
            push_unique(home_path.join("Library/pnpm"));
            push_unique(home_path.join(".local/share/pnpm"));

            // Discover newest installed fnm / nvm node versions sorted numerically by SemVer (e.g. v22 > v9)
            let version_roots = vec![
                (home_path.join(".fnm/node-versions"), "installation/bin"),
                (
                    home_path.join("Library/Application Support/fnm/node-versions"),
                    "installation/bin",
                ),
                (
                    home_path.join(".local/share/fnm/node-versions"),
                    "installation/bin",
                ),
                (home_path.join(".nvm/versions/node"), "bin"),
            ];
            for bin_dir in collect_semver_node_bins(&version_roots) {
                push_unique(bin_dir);
            }
        }

        #[cfg(target_os = "macos")]
        {
            push_unique(PathBuf::from("/opt/homebrew/bin"));
            push_unique(PathBuf::from("/opt/homebrew/sbin"));
        }
        #[cfg(target_os = "linux")]
        {
            push_unique(PathBuf::from("/snap/bin"));
        }
        push_unique(PathBuf::from("/usr/local/bin"));
        push_unique(PathBuf::from("/usr/bin"));
        push_unique(PathBuf::from("/bin"));
        push_unique(PathBuf::from("/usr/sbin"));
        push_unique(PathBuf::from("/sbin"));
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(home_path) = user_home_dir() {
            push_unique(home_path.join(".volta").join("bin"));
            push_unique(home_path.join(".cargo").join("bin"));
            push_unique(home_path.join(".local").join("bin"));
            push_unique(home_path.join("scoop").join("shims"));
        }
        if let Some(nvm_symlink) = env::var_os("NVM_SYMLINK") {
            push_unique(PathBuf::from(nvm_symlink));
        }
        if let Some(app_data) = env::var_os("APPDATA") {
            let p = PathBuf::from(app_data);
            push_unique(p.join("npm"));
        }
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            let p = PathBuf::from(local_app_data);
            push_unique(p.join("pnpm"));
            push_unique(p.join("Microsoft").join("WinGet").join("Links"));
            push_unique(p.join("Programs").join("Git").join("cmd"));
            push_unique(p.join("Programs").join("GitHub CLI"));
            push_unique(p.join("Programs").join("Microsoft VS Code").join("bin"));
        }
        if let Some(pf) = env::var_os("ProgramFiles") {
            let p = PathBuf::from(pf);
            push_unique(p.join("Git").join("cmd"));
            push_unique(p.join("GitHub CLI"));
            push_unique(p.join("nodejs"));
        }
    }

    env::join_paths(entries).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

fn resolve_executable(bin_name: &str, enriched_path: &OsString) -> PathBuf {
    #[cfg(target_os = "windows")]
    let suffixes = [".exe", ".cmd", ".bat", ""];
    #[cfg(not(target_os = "windows"))]
    let suffixes = [""];

    for dir in env::split_paths(enriched_path) {
        for suffix in suffixes {
            let candidate = dir.join(format!("{}{}", bin_name, suffix));
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from(bin_name)
}

fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

fn find_workspace_root(resource_dir: Option<PathBuf>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(res) = resource_dir {
        candidates.push(res);
    }

    if let Ok(cwd) = env::current_dir() {
        let mut cur = Some(cwd.as_path());
        while let Some(dir) = cur {
            candidates.push(dir.to_path_buf());
            cur = dir.parent();
        }
    }

    // Compile-time manifest dir (apps/desktop/src-tauri) -> walk up to workspace root
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let mut cur = Some(manifest_dir.as_path());
    while let Some(dir) = cur {
        candidates.push(dir.to_path_buf());
        cur = dir.parent();
    }

    for dir in candidates {
        let dist_server = dir.join("packages/engine/dist/server.js");
        let engine_pkg = dir.join("packages/engine/package.json");
        if dist_server.is_file() || engine_pkg.is_file() {
            return Some(dir);
        }
    }

    None
}

fn attach_engine_stdio(cmd: &mut Command) {
    if let Some(log_file) = open_engine_log_file() {
        if let Ok(err_file) = log_file.try_clone() {
            cmd.stdout(Stdio::from(log_file));
            cmd.stderr(Stdio::from(err_file));
            return;
        }
    }
    cmd.stdout(Stdio::inherit());
    cmd.stderr(Stdio::inherit());
}

fn spawn_engine_server(app: &tauri::App, auth_token: &str) -> Option<(Child, String)> {
    let resource_dir = app.path().resource_dir().ok().map(normalize_local_path);
    let enriched_path = build_enriched_path();
    let demo_repo_dir = normalize_local_path(
        user_home_dir()
            .map(|h| h.join(".prismreview").join("demo-angular-repo"))
            .unwrap_or_else(|| env::temp_dir().join("prismreview-demo-angular-repo")),
    );

    // 1. Prefer self-contained bundled engine inside app resources/engine
    if let Some(ref res_dir) = resource_dir {
        let engine_dir = normalize_local_path(res_dir.join("engine"));
        let bundled_server = normalize_local_path(engine_dir.join("dist").join("server.js"));
        if bundled_server.is_file() {
            let bundled_node = normalize_local_path(if cfg!(windows) {
                engine_dir.join("bin").join("node.exe")
            } else {
                engine_dir.join("bin").join("node")
            });
            let (node_bin, source_label) = if bundled_node.is_file() {
                (bundled_node, "bundled-node-22".to_string())
            } else {
                (
                    resolve_executable("node", &enriched_path),
                    "bundled-engine-system-node".to_string(),
                )
            };

            let mut cmd = Command::new(&node_bin);
            cmd.arg(&bundled_server)
                .current_dir(&engine_dir)
                .env("PATH", &enriched_path)
                .env("PRISM_PORT", ENGINE_PORT.to_string())
                .env("PORT", ENGINE_PORT.to_string())
                .env("PRISM_ENGINE_TOKEN", auth_token)
                .env("PRISM_ENGINE_AUTOSTART", "1")
                .env("PRISM_PARENT_PID", std::process::id().to_string())
                .env("PRISM_DEMO_REPO_DIR", &demo_repo_dir)
                .env("NODE_NO_WARNINGS", "1")
                .stdin(Stdio::null());
            configure_background_command(&mut cmd);
            attach_engine_stdio(&mut cmd);
            append_engine_log_line(&format!(
                "Spawning engine ({}) bin={} entry={} cwd={}",
                source_label,
                node_bin.display(),
                bundled_server.display(),
                engine_dir.display()
            ));

            match cmd.spawn() {
                Ok(child) => {
                    append_engine_log_line(&format!(
                        "Spawned engine PID={} ({})",
                        child.id(),
                        source_label
                    ));
                    return Some((child, source_label));
                }
                Err(err) => {
                    let msg = format!(
                        "Failed to spawn bundled engine ({}): {}",
                        node_bin.display(),
                        err
                    );
                    append_engine_log_line(&msg);
                    eprintln!("[PrismReview] {}", msg);
                }
            }
        } else {
            append_engine_log_line(&format!(
                "Bundled server not found at {} (resource_dir={})",
                bundled_server.display(),
                res_dir.display()
            ));
        }
    }

    // 2. Dev fallback: locate monorepo workspace root
    let workspace_root = find_workspace_root(resource_dir)?;
    let dist_server = normalize_local_path(workspace_root.join("packages/engine/dist/server.js"));

    if dist_server.is_file() {
        let node_bin = resolve_executable("node", &enriched_path);
        let mut cmd = Command::new(&node_bin);
        cmd.arg(&dist_server)
            .current_dir(&workspace_root)
            .env("PATH", &enriched_path)
            .env("PRISM_PORT", ENGINE_PORT.to_string())
            .env("PORT", ENGINE_PORT.to_string())
            .env("PRISM_ENGINE_TOKEN", auth_token)
            .env("PRISM_ENGINE_AUTOSTART", "1")
            .env("PRISM_PARENT_PID", std::process::id().to_string())
            .env("NODE_NO_WARNINGS", "1")
            .stdin(Stdio::null());
        configure_background_command(&mut cmd);
        attach_engine_stdio(&mut cmd);
        append_engine_log_line(&format!(
            "Spawning workspace engine bin={} entry={} cwd={}",
            node_bin.display(),
            dist_server.display(),
            workspace_root.display()
        ));
        match cmd.spawn() {
            Ok(child) => return Some((child, "workspace-node".to_string())),
            Err(err) => {
                let msg = format!("Failed to spawn node engine server: {}", err);
                append_engine_log_line(&msg);
                eprintln!("[PrismReview] {}", msg);
            }
        }
    }

    // 3. Fallback to `pnpm --filter @prism/engine serve`
    let pnpm_bin = resolve_executable("pnpm", &enriched_path);
    let mut cmd = Command::new(&pnpm_bin);
    cmd.args(["--filter", "@prism/engine", "serve"])
        .current_dir(&workspace_root)
        .env("PATH", &enriched_path)
        .env("PRISM_PORT", ENGINE_PORT.to_string())
        .env("PORT", ENGINE_PORT.to_string())
        .env("PRISM_ENGINE_TOKEN", auth_token)
        .env("PRISM_ENGINE_AUTOSTART", "1")
        .env("PRISM_PARENT_PID", std::process::id().to_string())
        .stdin(Stdio::null());
    configure_background_command(&mut cmd);
    attach_engine_stdio(&mut cmd);
    match cmd.spawn() {
        Ok(child) => Some((child, "workspace-pnpm".to_string())),
        Err(err) => {
            let msg = format!("Failed to spawn pnpm engine server: {}", err);
            append_engine_log_line(&msg);
            eprintln!("[PrismReview] {}", msg);
            None
        }
    }
}

fn shutdown_engine_child(app_handle: &tauri::AppHandle) {
    if let Some(state) = app_handle.try_state::<EngineProcessState>() {
        if let Ok(mut guard) = state.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    clear_engine_pid();
}

/// Enforce true frameless zero-border window styling across Windows 10/11 and Linux.
/// macOS achieves zero platform border via `decorations: false` + `transparent: true` + `shadow: false`.
#[cfg(target_os = "windows")]
fn apply_borderless_window_style(app: &tauri::App) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: isize,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWCP_ROUND: u32 = 2;
    const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;

    if let Some(window) = app.get_webview_window("main") {
        // Keep decorations & OS shadow disabled on transparent WebView2 so neither Windows 10
        // nor Windows 11 renders a native titlebar or 1px DWM white top-frame line.
        let _ = window.set_decorations(false);
        let _ = window.set_shadow(false);
        if let Ok(hwnd) = window.hwnd() {
            let raw_hwnd = hwnd.0 as isize;
            unsafe {
                let dark_mode: u32 = 1;
                let _ = DwmSetWindowAttribute(
                    raw_hwnd,
                    DWMWA_USE_IMMERSIVE_DARK_MODE,
                    &dark_mode as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
                let corner = DWMWCP_ROUND;
                let _ = DwmSetWindowAttribute(
                    raw_hwnd,
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    &corner as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
                let no_border = DWMWA_COLOR_NONE;
                let _ = DwmSetWindowAttribute(
                    raw_hwnd,
                    DWMWA_BORDER_COLOR,
                    &no_border as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn apply_borderless_window_style(app: &tauri::App) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_decorations(false);
        let _ = window.set_shadow(false);
    }
}

#[cfg(target_os = "macos")]
fn apply_borderless_window_style(_app: &tauri::App) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_launch_target = parse_initial_launch_args();
    let poller_stop_flag = Arc::new(AtomicBool::new(false));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(EngineProcessState {
            child: Mutex::new(None),
        })
        .manage(EngineAuthState {
            token: Mutex::new(None),
            source: Mutex::new("initializing".to_string()),
        })
        .manage(LaunchArgsState {
            initial_target: Mutex::new(initial_launch_target),
        })
        .manage(AutopilotPollerState {
            stop_flag: Arc::clone(&poller_stop_flag),
            poll_in_flight: Arc::new(AtomicBool::new(false)),
        })
        .invoke_handler(tauri::generate_handler![
            get_engine_url,
            get_engine_auth_token,
            get_diagnostics_report,
            take_launch_args,
            update_tray_badge
        ])
        .setup(|app| {
            apply_borderless_window_style(app);
            let auth_state = app.state::<EngineAuthState>();
            let existing = probe_existing_engine();
            if existing == ExistingEngineState::StaleTokenLocked {
                evict_stale_orphan_engine();
            }
            if existing != ExistingEngineState::OpenUnauthenticated {
                let session_token = generate_engine_token();
                if let Some((child, source_label)) = spawn_engine_server(app, &session_token) {
                    write_engine_pid(child.id());
                    if let Ok(mut tok_guard) = auth_state.token.lock() {
                        *tok_guard = Some(session_token);
                    }
                    if let Ok(mut src_guard) = auth_state.source.lock() {
                        *src_guard = source_label;
                    }
                    let state = app.state::<EngineProcessState>();
                    if let Ok(mut guard) = state.child.lock() {
                        *guard = Some(child);
                    };
                } else if let Ok(mut src_guard) = auth_state.source.lock() {
                    *src_guard = "spawn-failed".to_string();
                }
            } else if let Ok(mut src_guard) = auth_state.source.lock() {
                *src_guard = "external-existing".to_string();
            }
            if let Err(err) = setup_autopilot_tray(app) {
                eprintln!("[PrismReview] Failed to initialize Menu Bar tray icon: {}", err);
            }
            let stop_flag = Arc::clone(&app.state::<AutopilotPollerState>().stop_flag);
            start_autopilot_tray_poller(app.handle().clone(), stop_flag);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building PrismReview Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(poller) = app_handle.try_state::<AutopilotPollerState>() {
                poller.stop_flag.store(true, Ordering::Relaxed);
            }
            shutdown_engine_child(app_handle);
        }
    });
}
