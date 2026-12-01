use super::*;
use reqwest::blocking::Client;
use std::sync::Mutex;

fn call(path: &str, body: Value) -> Response<Value> {
    let endpoint = format!("{}{path}", cloud::URL);
    let reply = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(failure)?
        .post(endpoint)
        .header("apikey", cloud::KEY)
        .json(&body)
        .send()
        .map_err(|_| "الاتصال بالمحل ما كملش. هنجرب مع رجوع النت.")?;
    if !reply.status().is_success() {
        return Err(match reply.status().as_u16() {
            400 => "بيانات الطلب مش كاملة.",
            401 | 403 => "الكود انتهى أو الجهاز مش مربوط.",
            409 => "في تعارض مع نسخة المحل. بيانات الجهاز محفوظة.",
            503 if path.contains("baba-drive") => {
                "ربط Google Drive محتاج إعداد حساب Google الخاص بالتطبيق."
            }
            _ => "خدمة المزامنة مش متاحة دلوقتي.",
        }
        .into());
    }
    reply.json().map_err(failure)
}

fn rpc(name: &str, body: Value) -> Response<Value> {
    call(&format!("/rest/v1/rpc/baba_mobile_{name}"), body)
}

#[derive(Clone)]
struct Cycle {
    role: String,
    revision: i64,
    dirty: bool,
    local: Option<String>,
    backed_up: Option<String>,
}

impl Store {
    pub(crate) fn mobile_dispatch(
        state: &Mutex<Self>,
        request: &Value,
        token: Option<&str>,
    ) -> Response<Value> {
        let action = field(request, "action")?;
        let cycle = {
            let mut store = state.lock().map_err(failure)?;
            let role = store.get("mobile_role")?.unwrap_or_default();
            if action == "mobile_status" {
                return Ok(
                    json!({"role":role, "updated_at":store.get("mobile_updated")?, "backup_at":store.get("drive_uploaded")?,
                    "drive_account":store.get("drive_account")?, "error":store.get("mobile_error")?}),
                );
            }
            let admin = token.is_some() && token == store.token.as_deref();
            if action != "mobile_tick" && action != "mobile_pair" && !admin {
                return Err("ادخل الرقم السري للإدارة الأول.".into());
            }
            if action == "mobile_pair" {
                if role == "tablet" || has_business_data(&store.load_data()?) {
                    return Err(
                        "استخدم كود الربط على تطبيق جديد للمتابعة. بيانات الجهاز الحالي محفوظة."
                            .into(),
                    );
                }
            }
            if action == "mobile_tick" && role.is_empty() {
                return Ok(json!({ "changed": false }));
            }
            if store.mobile_busy || store.cloud_busy {
                return Ok(json!({"busy":true,"changed":false}));
            }
            let cycle = Cycle {
                role,
                revision: store
                    .get("mobile_revision")?
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0),
                dirty: store.get("mobile_dirty")?.as_deref() != Some("0"),
                local: store.get("data")?,
                backed_up: store.get("drive_checked")?,
            };
            store.mobile_busy = true;
            cycle
        };
        let result = Self::run_mobile(state, action, request, cycle);
        let mut store = state.lock().map_err(failure)?;
        store.mobile_busy = false;
        if action == "mobile_tick" {
            store.put(
                "mobile_error",
                result.as_ref().err().map_or("", String::as_str),
            )?;
        }
        result
    }

    fn run_mobile(
        state: &Mutex<Self>,
        action: &str,
        request: &Value,
        cycle: Cycle,
    ) -> Response<Value> {
        let secret = cloud::credential::device()?;
        match action {
            "mobile_activate" | "mobile_pair" => {
                let tablet = action == "mobile_activate";
                if (tablet && cycle.role == "viewer") || (!tablet && cycle.role == "tablet") {
                    return Err("اختار جهاز جديد للربط.".into());
                }
                let code = request["code"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let data = json!({"device_secret":secret,"pairing_code":code,"tablet":tablet});
                let role = if tablet && code.is_none() {
                    cloud::Cloud::remembered()?.rpc("baba_mobile_register", data)?
                } else {
                    rpc("register", data)?
                };
                let linked = field(&role, "role")?;
                let mut store = state.lock().map_err(failure)?;
                store.put("mobile_role", linked)?;
                Ok(json!({"role":linked}))
            }
            "mobile_code" => rpc("pair_code", json!({"device_secret":secret})),
            "mobile_drive_connect" => {
                if cycle.role != "tablet" {
                    return Err("اربط التابلت بالمحل الأول.".into());
                }
                let response = call(
                    "/functions/v1/baba-drive/connect",
                    json!({"device_secret":secret}),
                )?;
                let link = field(&response, "url")?;
                if !link.starts_with("https://accounts.google.com/") {
                    return Err("رابط حساب Google مش صالح.".into());
                }
                #[cfg(any(target_os = "android", target_os = "ios"))]
                {
                    use tauri_plugin_opener::OpenerExt;
                    let app = state.lock().map_err(failure)?.app.clone();
                    app.opener().open_url(link, None::<&str>).map_err(failure)?;
                }
                state.lock().map_err(failure)?.put("drive_checked", "")?;
                Ok(json!({"opened":true}))
            }
            "mobile_tick" => {
                let revision = cycle.revision;
                let tablet = cycle.role == "tablet";
                let mut changed = false;
                if tablet && cycle.dirty && cycle.local.is_some() {
                    let raw = cycle.local.as_deref().unwrap();
                    let data: Value = serde_json::from_str(raw).map_err(failure)?;
                    let response = rpc(
                        "push",
                        json!({"device_secret":secret,"expected_revision":revision,"new_data":data}),
                    )?;
                    let store = state.lock().map_err(failure)?;
                    set_checkpoint(&store, &response)?;
                    if store.get("data")?.as_deref() == Some(raw) {
                        store.put("mobile_dirty", "0")?;
                    }
                } else {
                    let last = if cycle.local.is_some() { revision } else { -1 };
                    let response = rpc(
                        "pull",
                        json!({"device_secret":secret,"known_revision":last}),
                    )?;
                    let mut store = state.lock().map_err(failure)?;
                    if !response["data"].is_null()
                        && (!tablet || (cycle.local.is_none() && store.get("data")?.is_none()))
                    {
                        let backup = Backup {
                            version: 1,
                            saved_at: field(&response, "updated_at")?.into(),
                            data: serde_json::from_value(response["data"].clone())
                                .map_err(failure)?,
                        };
                        validate_backup(&backup)?;
                        // Both the new data and its revision survive an interrupted download.
                        let tx = store.db.transaction().map_err(failure)?;
                        let rev = response["revision"]
                            .as_i64()
                            .ok_or("رقم نسخة المحل مش صحيح.")?
                            .to_string();
                        for (key, val) in [
                            ("data", response["data"].to_string()),
                            ("mobile_revision", rev),
                            ("mobile_updated", backup.saved_at),
                            ("mobile_dirty", "0".to_owned()),
                        ] {
                            tx.execute("INSERT INTO app_state VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload", params![key,val]).map_err(failure)?;
                        }
                        tx.commit().map_err(failure)?;
                        changed = true;
                    } else if !tablet || response["revision"].as_i64() == Some(revision) {
                        set_checkpoint(&store, &response)?;
                    }
                }

                if tablet && drive_check_due(cycle.backed_up.as_deref()) {
                    // Failure to write an optional Drive copy cannot interrupt synchronization.
                    if let Ok(reply) = call(
                        "/functions/v1/baba-drive/backup",
                        json!({"device_secret":secret}),
                    ) {
                        let store = state.lock().map_err(failure)?;
                        store.put("drive_checked", &Utc::now().to_rfc3339())?;
                        for (field, key) in [
                            ("uploaded_at", "drive_uploaded"),
                            ("account", "drive_account"),
                        ] {
                            if let Some(value) = reply[field].as_str() {
                                store.put(key, value)?;
                            }
                        }
                    } else {
                        state
                            .lock()
                            .map_err(failure)?
                            .put("drive_checked", &Utc::now().to_rfc3339())?;
                    }
                }
                Ok(json!({"changed":changed}))
            }
            _ => Err("الطلب ده مش معروف.".into()),
        }
    }
}

fn drive_check_due(value: Option<&str>) -> bool {
    value
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .is_none_or(|last| Utc::now().signed_duration_since(last) >= chrono::Duration::minutes(5))
}

fn set_checkpoint(store: &Store, response: &Value) -> Response<()> {
    let revision = response["revision"]
        .as_i64()
        .ok_or("رقم نسخة المحل مش صحيح.")?;
    store.put("mobile_revision", &revision.to_string())?;
    if let Some(at) = response["updated_at"].as_str() {
        store.put("mobile_updated", at)?;
    }
    Ok(())
}

fn has_business_data(data: &Data) -> bool {
    !data.people.is_empty()
        || !data.bookings.is_empty()
        || !data.categories.is_empty()
        || !data.expenses.is_empty()
}
