#[tauri::command]
fn get_companion_runtime_info(app: tauri::AppHandle) -> serde_json::Value {
    serde_json::json!({
        "appVersion": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "mobile": cfg!(mobile)
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![get_companion_runtime_info])
        .run(tauri::generate_context!())
        .expect("error while running PrismReview Companion Tauri application");
}
