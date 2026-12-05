use std::collections::HashSet;
use std::env;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent};

const ENGINE_HOST: &str = "127.0.0.1";
const ENGINE_PORT: u16 = 47891;
const ENGINE_URL: &str = "http://127.0.0.1:47891";

struct EngineProcessState {
    child: Mutex<Option<Child>>,
}

#[tauri::command]
fn get_engine_url() -> String {
    ENGINE_URL.to_string()
}

fn is_engine_reachable() -> bool {
    let addr: SocketAddr = match format!("{}:{}", ENGINE_HOST, ENGINE_PORT).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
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

        // Also discover newest installed fnm node version (e.g. ~/.fnm/node-versions/v26.x/installation/bin)
        let fnm_versions = PathBuf::from(&home).join(".fnm/node-versions");
        if let Ok(entries) = std::fs::read_dir(&fnm_versions) {
            let mut version_bins: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("installation/bin"))
                .filter(|p| p.join("node").is_file())
                .collect();
            version_bins.sort();
            version_bins.reverse();
            for bin_dir in version_bins {
                push_unique(bin_dir.to_string_lossy().to_string());
            }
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
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(EngineProcessState {
            child: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![get_engine_url])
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
