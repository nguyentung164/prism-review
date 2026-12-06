use std::collections::HashSet;
use std::env;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Manager, RunEvent};

const ENGINE_HOST: &str = "127.0.0.1";
const ENGINE_PORT: u16 = 47891;
const ENGINE_URL: &str = "http://127.0.0.1:47891";

struct EngineProcessState {
    child: Mutex<Option<Child>>,
}

struct LaunchArgsState {
    initial_target: Mutex<Option<serde_json::Value>>,
}

#[tauri::command]
fn get_engine_url() -> String {
    ENGINE_URL.to_string()
}

#[tauri::command]
fn take_launch_args(state: tauri::State<'_, LaunchArgsState>) -> Option<serde_json::Value> {
    state.initial_target.lock().ok().and_then(|mut guard| guard.take())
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

fn is_engine_reachable() -> bool {
    let addr: SocketAddr = match format!("{}:{}", ENGINE_HOST, ENGINE_PORT).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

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

fn build_enriched_path() -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_unique = |dir: String| {
        if !dir.is_empty() && seen.insert(dir.clone()) {
            entries.push(dir);
        }
    };

    // Preserve current PATH first (includes active fnm/nvm/volta shims when launched from shell)
    if let Ok(existing) = env::var("PATH") {
        for part in existing.split(':') {
            push_unique(part.to_string());
        }
    }

    // Standard macOS CLI locations so gh, claude, codex, node, pnpm are found from Finder/Spotlight
    if let Ok(home) = env::var("HOME") {
        push_unique(format!("{}/.local/bin", home));
        push_unique(format!("{}/.volta/bin", home));
        push_unique(format!("{}/.fnm/aliases/default/bin", home));
        push_unique(format!("{}/.fnm/current/bin", home));
        push_unique(format!("{}/Library/Application Support/fnm/aliases/default/bin", home));
        push_unique(format!("{}/.local/share/fnm/aliases/default/bin", home));
        push_unique(format!("{}/.nvm/current/bin", home));
        push_unique(format!("{}/.cargo/bin", home));
        push_unique(format!("{}/Library/pnpm", home));

        // Discover newest installed fnm / nvm node versions sorted numerically by SemVer (e.g. v22 > v9)
        let home_path = PathBuf::from(&home);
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
            push_unique(bin_dir.to_string_lossy().to_string());
        }
    }

    push_unique("/opt/homebrew/bin".to_string());
    push_unique("/opt/homebrew/sbin".to_string());
    push_unique("/usr/local/bin".to_string());
    push_unique("/usr/bin".to_string());
    push_unique("/bin".to_string());
    push_unique("/usr/sbin".to_string());
    push_unique("/sbin".to_string());

    entries.join(":")
}

fn resolve_executable(bin_name: &str, enriched_path: &str) -> String {
    for dir in enriched_path.split(':') {
        let candidate = Path::new(dir).join(bin_name);
        if candidate.is_file() {
            return candidate.to_string_lossy().to_string();
        }
    }
    bin_name.to_string()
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

fn spawn_engine_server(app: &tauri::App) -> Option<Child> {
    let resource_dir = app.path().resource_dir().ok();
    let enriched_path = build_enriched_path();

    // 1. Check bundled resource server.js directly (if packaged inside .app Resources)
    if let Some(ref res_dir) = resource_dir {
        let bundled_server = res_dir.join("engine/dist/server.js");
        if bundled_server.is_file() {
            let node_bin = resolve_executable("node", &enriched_path);
            if let Ok(child) = Command::new(&node_bin)
                .arg(&bundled_server)
                .env("PATH", &enriched_path)
                .env("PRISM_PORT", ENGINE_PORT.to_string())
                .env("PORT", ENGINE_PORT.to_string())
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .spawn()
            {
                return Some(child);
            }
        }
    }

    // 2. Locate monorepo workspace root
    let workspace_root = find_workspace_root(resource_dir)?;
    let dist_server = workspace_root.join("packages/engine/dist/server.js");

    if dist_server.is_file() {
        let node_bin = resolve_executable("node", &enriched_path);
        match Command::new(&node_bin)
            .arg(&dist_server)
            .current_dir(&workspace_root)
            .env("PATH", &enriched_path)
            .env("PRISM_PORT", ENGINE_PORT.to_string())
            .env("PORT", ENGINE_PORT.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
        {
            Ok(child) => return Some(child),
            Err(err) => {
                eprintln!("[PrismReview] Failed to spawn node engine server: {}", err);
            }
        }
    }

    // 3. Fallback to `pnpm --filter @prism/engine serve`
    let pnpm_bin = resolve_executable("pnpm", &enriched_path);
    match Command::new(&pnpm_bin)
        .args(["--filter", "@prism/engine", "serve"])
        .current_dir(&workspace_root)
        .env("PATH", &enriched_path)
        .env("PRISM_PORT", ENGINE_PORT.to_string())
        .env("PORT", ENGINE_PORT.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => Some(child),
        Err(err) => {
            eprintln!("[PrismReview] Failed to spawn pnpm engine server: {}", err);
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
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_launch_target = parse_initial_launch_args();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(EngineProcessState {
            child: Mutex::new(None),
        })
        .manage(LaunchArgsState {
            initial_target: Mutex::new(initial_launch_target),
        })
        .invoke_handler(tauri::generate_handler![get_engine_url, take_launch_args])
        .setup(|app| {
            if !is_engine_reachable() {
                if let Some(child) = spawn_engine_server(app) {
                    let state = app.state::<EngineProcessState>();
                    if let Ok(mut guard) = state.child.lock() {
                        *guard = Some(child);
                    };
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building PrismReview Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            shutdown_engine_child(app_handle);
        }
    });
}
