mod store;

use serde_json::Value;
use std::sync::Mutex;
use tauri::Manager;

#[tauri::command]
async fn dispatch(
    app: tauri::AppHandle,
    request: Value,
    token: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<store::Store>>();
        if request["action"]
            .as_str()
            .is_some_and(|action| action.starts_with("mobile_"))
        {
            return store::Store::mobile_dispatch(&state, &request, token.as_deref());
        }
        if matches!(
            request["action"].as_str(),
            Some(
                "cloud_connect"
                    | "cloud_disconnect"
                    | "cloud_status"
                    | "cloud_export"
                    | "cloud_preview"
            )
        ) {
            return store::Store::cloud_dispatch(&state, &request, token.as_deref());
        }
        let mut store = state.lock().map_err(|_| "اقفل البرنامج وافتحه تاني.")?;
        store.dispatch(request, token.as_deref())
    })
    .await
    .map_err(|_| "الطلب ما كملش.")?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    builder
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            #[cfg(mobile)]
            let store = store::Store::open(&dir.join("baba.sqlite"), app.handle().clone())?;
            #[cfg(not(mobile))]
            let store = store::Store::open(&dir.join("baba.sqlite"))?;
            app.manage(Mutex::new(store));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![dispatch])
        .run(tauri::generate_context!())
        .expect("BABA 3BDO could not start");
}
