mod store;

#[cfg(any(target_os = "android", test))]
mod contacts;

use serde_json::Value;
use std::sync::Mutex;
use tauri::Manager;

#[derive(serde::Deserialize, serde::Serialize)]
struct BookingContact {
    name: String,
    phone: String,
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn pick_booking_contact(app: tauri::AppHandle) -> Result<Option<BookingContact>, String> {
    use tauri::plugin::{mobile::PluginInvokeError, PluginHandle};

    let picker = app.state::<PluginHandle<tauri::Wry>>();
    let selected: Option<BookingContact> = picker
        .run_mobile_plugin_async("pick", ())
        .await
        .map_err(|error| match error {
            PluginInvokeError::InvokeRejected(response) => response
                .message
                .unwrap_or_else(|| "ما قدرناش نفتح جهات الاتصال. اكتب الرقم يدوي.".into()),
            _ => "ما قدرناش نفتح جهات الاتصال. اكتب الرقم يدوي.".into(),
        })?;
    Ok(selected.map(|mut contact| {
        contact.phone = contacts::normalize_phone(&contact.phone);
        contact
    }))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn pick_booking_contact() -> Result<Option<BookingContact>, String> {
    Err("اختيار جهات الاتصال متاح على أندرويد. اكتب الرقم يدوي.".into())
}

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
    #[cfg(target_os = "android")]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("booking-contacts")
            .setup(|app, api| {
                let picker =
                    api.register_android_plugin("com.baba3bdo.mobile", "ContactPickerPlugin")?;
                app.manage(picker);
                Ok(())
            })
            .build(),
    );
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
        .invoke_handler(tauri::generate_handler![dispatch, pick_booking_contact])
        .run(tauri::generate_context!())
        .expect("BABA 3BDO could not start");
}
