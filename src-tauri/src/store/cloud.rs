use super::*;
use reqwest::blocking::Client;
use std::collections::BTreeMap;

pub(super) const URL: &str = "https://zbtluypacioqegfssqny.supabase.co";
pub(super) const KEY: &str = "sb_publishable_oyPg9IcUWIMmBFcg46d-Vg_8MXtR6eG";

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Record {
    id: String,
    payload: Value,
    revision: i64,
    exported: i64,
    created: i64,
    modified: i64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Flight {
    operation: String,
    records: Vec<Record>,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Sync {
    records: Vec<Record>,
    flight: Option<Flight>,
    pub(super) last_export: Option<String>,
}

impl Sync {
    pub(super) fn pending(&self) -> usize {
        self.records
            .iter()
            .filter(|r| r.revision > r.exported)
            .count()
    }

    pub(super) fn update(&mut self, data: &Data) {
        let now = Utc::now().timestamp_millis();
        let mut previous: BTreeMap<_, _> =
            self.records.drain(..).map(|r| (r.id.clone(), r)).collect();
        let mut next = Vec::new();
        for (id, mut payload) in flatten(data) {
            payload["rebuilt"] = json!(1);
            let record = match previous.remove(&id) {
                Some(mut record) => {
                    if record.payload != payload {
                        record.payload = payload;
                        record.revision += 1;
                        record.modified = now.max(record.modified);
                    }
                    record
                }
                None => Record {
                    id,
                    payload,
                    revision: 1,
                    exported: 0,
                    created: now,
                    modified: now,
                },
            };
            next.push(record);
        }
        for mut record in previous.into_values() {
            if record.payload["deleted"] != true
                || [
                    "inventory_movement",
                    "billing_service",
                    "billing_invoice",
                    "billing_price",
                    "billing_valuation",
                    "staff_terms",
                    "staff_review",
                    "shop_expense",
                ]
                .iter()
                .any(|key| record.payload.get(key).is_some())
            {
                let parent = record
                    .payload
                    .get("employee")
                    .or_else(|| record.payload.get("category"))
                    .cloned();
                let mut tombstone =
                    json!({"kind":record.payload["kind"],"rebuilt":1,"deleted":true});
                if let Some(parent) = parent {
                    let key = if record.payload["kind"] == "item" {
                        "category"
                    } else {
                        "employee"
                    };
                    tombstone[key] = parent;
                }
                record.payload = tombstone;
                record.revision += 1;
                record.modified = now.max(record.modified);
            }
            next.push(record);
        }
        self.records = next;
    }
}

pub(super) fn stable(key: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("com.baba3bdo.rebuilt/{key}").as_bytes(),
    )
    .to_string()
}

fn flatten(data: &Data) -> Vec<(String, Value)> {
    let mut rows = Vec::new();
    for person in &data.people {
        rows.push((
            person.id.clone(),
            json!({"kind":"employee","id":person.id,"name":person.name,
            "barber":person.barber,"active":person.active,"start_min":person.start_min}),
        ));
        for (index, period) in person.periods.iter().enumerate() {
            rows.push((stable(&format!("period/{}/{index}",person.id)),json!({"kind":"period","employee":person.id,"index":index,"start":period.start,"end":period.end})));
        }
    }
    for booking in &data.bookings {
        let mut value = json!(booking);
        value["kind"] = json!("booking");
        rows.push((booking.id.clone(), value));
    }
    for shift in &data.shifts {
        let mut value = json!(shift);
        value["kind"] = json!("attendance");
        rows.push((
            stable(&format!("shift/{}/{}", shift.employee, shift.day)),
            value,
        ));
    }
    for category in &data.categories {
        rows.push((
            category.id.clone(),
            json!({"kind":"category","id":category.id,"name":category.name}),
        ));
        for (index, item) in category.items.iter().enumerate() {
            rows.push((
                stable(&format!("item/{}/{item}", category.id)),
                json!({"kind":"item","category":category.id,"name":item,"index":index}),
            ));
        }
    }
    if let Some(theme) = &data.theme {
        rows.push((stable("settings"), json!({"kind":"settings","theme":theme})));
    }
    for movement in &data.inventory {
        // Older clients skip and preserve deleted category records.
        rows.push((
            movement.id.clone(),
            json!({"kind":"category","deleted":true,"inventory_movement":movement}),
        ));
    }
    for service in &data.services {
        rows.push((
            service.id.clone(),
            json!({"kind":"category","deleted":true,"billing_service":service}),
        ));
    }
    for bill in &data.invoices {
        rows.push((
            bill.id.clone(),
            json!({"kind":"category","deleted":true,"billing_invoice":bill}),
        ));
    }
    for price in &data.prices {
        rows.push((
            stable(&format!("billing/price/{}", price.item)),
            json!({"kind":"category","deleted":true,"billing_price":price}),
        ));
    }
    for valuation in &data.valuations {
        rows.push((
            stable(&format!("billing/valuation/{}", valuation.movement)),
            json!({"kind":"category","deleted":true,"billing_valuation":valuation}),
        ));
    }
    for row in &data.terms {
        rows.push((
            stable(&format!("staff/terms/{}/{}", row.employee, row.effective)),
            json!({"kind":"category","deleted":true,"staff_terms":row}),
        ));
    }
    for row in &data.reviews {
        rows.push((
            stable(&format!("staff/review/{}/{}", row.employee, row.day)),
            json!({"kind":"category","deleted":true,"staff_review":row}),
        ));
    }
    for row in &data.expenses {
        rows.push((
            row.id.clone(),
            json!({"kind":"category","deleted":true,"shop_expense":row}),
        ));
    }
    rows
}

fn unpack(records: &[Record]) -> Response<Data> {
    let mut data = Data::default();
    let mut periods = Vec::new();
    let mut items = Vec::new();
    for record in records {
        let row = &record.payload;
        if row["rebuilt"] != 1 {
            return Err("النسخة السحابية تخص تنسيق الإصدار القديم.".into());
        }
        if let Some(value) = row.get("inventory_movement") {
            let movement: inventory::Movement =
                serde_json::from_value(value.clone()).map_err(failure)?;
            if row["kind"] != "category" || row["deleted"] != true || movement.id != record.id {
                return Err("سجل المخزون السحابي غير صالح.".into());
            }
            data.inventory.push(movement);
            continue;
        }
        if row["kind"] == "category" && row["deleted"] == true {
            macro_rules! billing_record {
                ($key:literal, $field:ident, $ty:ty, $row_id:expr) => {
                    if let Some(value) = row.get($key) {
                        let entry: $ty = serde_json::from_value(value.clone()).map_err(failure)?;
                        if ($row_id)(&entry) != record.id { return Err("سجل الفواتير أو الأسعار السحابي غير صالح.".into()); }
                        data.$field.push(entry);
                        continue;
                    }
                };
            }
            billing_record!(
                "billing_service",
                services,
                billing::Service,
                |item: &billing::Service| item.id.clone()
            );
            billing_record!(
                "billing_invoice",
                invoices,
                billing::Invoice,
                |item: &billing::Invoice| item.id.clone()
            );
            billing_record!(
                "billing_price",
                prices,
                billing::Price,
                |item: &billing::Price| stable(&format!("billing/price/{}", item.item))
            );
            billing_record!(
                "billing_valuation",
                valuations,
                billing::Valuation,
                |item: &billing::Valuation| stable(&format!("billing/valuation/{}", item.movement))
            );
            billing_record!(
                "staff_terms",
                terms,
                operations::Terms,
                |row: &operations::Terms| stable(&format!(
                    "staff/terms/{}/{}",
                    row.employee, row.effective
                ))
            );
            billing_record!(
                "staff_review",
                reviews,
                operations::Review,
                |row: &operations::Review| stable(&format!(
                    "staff/review/{}/{}",
                    row.employee, row.day
                ))
            );
            billing_record!(
                "shop_expense",
                expenses,
                operations::Expense,
                |row: &operations::Expense| row.id.clone()
            );
        }
        if row["deleted"] == true {
            continue;
        }
        match field(row, "kind")? {
            "employee" => {
                let mut person = row.clone();
                person["periods"] = json!([]);
                data.people
                    .push(serde_json::from_value(person).map_err(failure)?);
            }
            "period" => periods.push(row),
            "booking" => data
                .bookings
                .push(serde_json::from_value(row.clone()).map_err(failure)?),
            "attendance" => data
                .shifts
                .push(serde_json::from_value(row.clone()).map_err(failure)?),
            "category" => data.categories.push(Category {
                id: field(row, "id")?.into(),
                name: field(row, "name")?.into(),
                items: Vec::new(),
            }),
            "item" => items.push(row),
            "settings" => data.theme = Some(field(row, "theme")?.into()),
            _ => return Err("النسخة السحابية فيها نوع سجل غير معروف.".into()),
        }
    }
    periods.sort_by_key(|row| row["index"].as_u64());
    for row in periods {
        data.people
            .iter_mut()
            .find(|p| p.id == row["employee"])
            .ok_or("بيانات الموظف ناقصة في النسخة.")?
            .periods
            .push(serde_json::from_value(row.clone()).map_err(failure)?);
    }
    items.sort_by_key(|row| row["index"].as_u64());
    for row in items {
        data.categories
            .iter_mut()
            .find(|c| c.id == row["category"])
            .ok_or("بيانات النوع ناقصة في النسخة.")?
            .items
            .push(field(row, "name")?.into());
    }
    data.inventory
        .sort_by(|left, right| left.order().cmp(&right.order()));
    Ok(data)
}

pub(super) struct Cloud {
    client: Client,
    token: String,
    refresh: String,
}

impl Cloud {
    fn session(grant: &str, body: Value) -> Response<Self> {
        let client = Client::builder()
            .timeout(Duration::from_secs(25))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(failure)?;
        let response = client
            .post(format!("{URL}/auth/v1/token?grant_type={grant}"))
            .header("apikey", KEY)
            .json(&body)
            .send()
            .map_err(|_| "الاتصال بقاعدة البيانات ما كملش.")?;
        if !response.status().is_success() {
            return Err("بيانات الدخول مش صحيحة أو جلسة النسخ انتهت. سجل دخول تاني.".into());
        }
        let value: Value = response.json().map_err(failure)?;
        let token = field(&value, "access_token")?.into();
        let refresh = field(&value, "refresh_token")?.into();
        Ok(Self {
            client,
            token,
            refresh,
        })
    }

    pub(super) fn remembered() -> Response<Self> {
        let token = credential::read()?.ok_or("سجّل دخول لحساب النسخ الأول.")?;
        let cloud = Self::session("refresh_token", json!({"refresh_token":token}))?;
        credential::write(&cloud.refresh)?;
        Ok(cloud)
    }

    pub(super) fn rpc(&self, function: &str, input: Value) -> Response<Value> {
        let response = self
            .client
            .post(format!("{URL}/rest/v1/rpc/{function}"))
            .header("apikey", KEY)
            .bearer_auth(&self.token)
            .json(&input)
            .send()
            .map_err(|_| "الاتصال بقاعدة البيانات ما كملش.")?;
        if !response.status().is_success() {
            let code = response.status().as_u16();
            return Err(match code {
                401 | 403 => "الحساب ده معندوش صلاحية النسخ.",
                409 => "في تعارض مع البيانات السحابية. بيانات الجهاز لسه محفوظة.",
                _ => "خدمة النسخ رفضت الطلب. بيانات الجهاز لسه محفوظة.",
            }
            .into());
        }
        response.json().map_err(failure)
    }
}

impl Store {
    pub(super) fn sync(&self, data: &Data) -> Response<Sync> {
        let mut sync: Sync = self
            .get("sync")?
            .map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(failure)?
            .unwrap_or_default();
        sync.update(data);
        Ok(sync)
    }

    pub(crate) fn cloud_dispatch(
        state: &std::sync::Mutex<Self>,
        request: &Value,
        token: Option<&str>,
    ) -> Response<Value> {
        let action = field(request, "action")?;
        {
            let mut store = state.lock().map_err(failure)?;
            if token.is_none() || token != store.token.as_deref() {
                return Err("ادخل الرقم السري للإدارة الأول.".into());
            }
            if store.cloud_busy {
                return Err("في عملية نسخ شغّالة دلوقتي.".into());
            }
            store.cloud_busy = true;
            store.progress = (0, 0);
            if action == "cloud_preview" {
                store.preview = None;
            }
        }
        let result = Self::cloud_request(state, action, &request, token);
        let mut store = state.lock().map_err(failure)?;
        store.cloud_busy = false;
        store.progress = (0, 0);
        if action == "cloud_export" {
            let message = match &result {
                Ok(_) => "الحفظ السحابي اتأكد.",
                Err(message) => message,
            };
            let _ = store.put("last_cloud_result", message);
        }
        result
    }

    fn cloud_request(
        state: &std::sync::Mutex<Self>,
        action: &str,
        request: &Value,
        token: Option<&str>,
    ) -> Response<Value> {
        if action == "cloud_connect" {
            let email = field(request, "email")?.trim();
            let password = field(request, "password")?;
            if email.is_empty() || email.len() > 254 || password.is_empty() || password.len() > 1024
            {
                return Err("راجع الإيميل وكلمة سر حساب النسخ.".into());
            }
            let cloud = Cloud::session("password", json!({"email":email,"password":password}))?;
            cloud.rpc("baba_backup_status", json!({}))?;
            let store = state.lock().map_err(failure)?;
            if token != store.token.as_deref() {
                return Err("ادخل الرقم السري للإدارة الأول.".into());
            }
            credential::write(&cloud.refresh)?;
            return Ok(json!({"connected":true}));
        }
        if action == "cloud_disconnect" {
            credential::clear()?;
            return Ok(json!({"connected":false}));
        }
        let cloud = Cloud::remembered()?;
        match action {
            "cloud_status" => cloud.rpc("baba_backup_status", json!({})),
            "cloud_preview" => {
                let snapshot = cloud.rpc("baba_backup_snapshot", json!({}))?;
                let saved_at = field(&snapshot, "saved_at")
                    .map_err(|_| "لسه مفيش نسخة محفوظة على قاعدة البيانات.")?
                    .to_owned();
                let rows: Vec<Record> =
                    serde_json::from_value(snapshot["records"].clone()).map_err(failure)?;
                let backup = Backup {
                    version: 1,
                    saved_at: saved_at.clone(),
                    data: unpack(&rows)?,
                };
                validate_backup(&backup)?;
                let mut store = state.lock().map_err(failure)?;
                if token != store.token.as_deref() {
                    return Err("ادخل الرقم السري للإدارة الأول.".into());
                }
                let sync = store.sync(&store.load_data()?)?;
                let id = id();
                let result = json!({"id":id,"from_cloud":true,"saved_at":saved_at,"count":count(&backup.data),"pending":sync.pending()});
                store.preview = Some((
                    id,
                    backup,
                    Some(Sync {
                        records: rows,
                        flight: None,
                        last_export: Some(saved_at),
                    }),
                ));
                Ok(result)
            }
            "cloud_export" => {
                let flight = {
                    let mut store = state.lock().map_err(failure)?;
                    let mut sync = store.sync(&store.load_data()?)?;
                    if sync.flight.is_none() {
                        let mut records: Vec<_> = sync
                            .records
                            .iter()
                            .filter(|r| r.revision > r.exported)
                            .cloned()
                            .collect();
                        if !records.is_empty() {
                            records.sort_by_key(|record| match record.payload["kind"].as_str() {
                                Some("employee" | "category") => 0,
                                _ => 1,
                            });
                            sync.flight = Some(Flight {
                                operation: id(),
                                records,
                            });
                            store.put("sync", &serde_json::to_string(&sync).map_err(failure)?)?;
                        }
                    }
                    if let Some(flight) = &sync.flight {
                        store.progress.0 = flight.records.len();
                    }
                    sync.flight
                };
                let Some(flight) = flight else {
                    cloud.rpc("baba_backup_status", json!({}))?;
                    return Ok(json!({"count":0}));
                };
                let total = flight.records.len();
                for (part, batch) in flight.records.chunks(200).enumerate() {
                    cloud.rpc(
                        "baba_stage_backup",
                        json!({"operation_id":flight.operation,"part":part,"batch":batch}),
                    )?;
                    state.lock().map_err(failure)?.progress.1 += batch.len();
                }
                let result = cloud.rpc("baba_commit_backup",json!({"operation_id":flight.operation,"parts":total.div_ceil(200),"record_count":total}))?;
                if result.as_u64() != Some(total as u64) {
                    return Err("ما اتأكدش حفظ كل السجلات.".into());
                }
                let versions: BTreeMap<_, _> = flight
                    .records
                    .iter()
                    .map(|r| (r.id.as_str(), r.revision))
                    .collect();
                let store = state.lock().map_err(failure)?;
                let mut sync = store.sync(&store.load_data()?)?;
                for record in &mut sync.records {
                    if let Some(revision) = versions.get(record.id.as_str()) {
                        record.exported = *revision;
                    }
                }
                sync.flight = None;
                sync.last_export = Some(Utc::now().to_rfc3339());
                store.put("sync", &serde_json::to_string(&sync).map_err(failure)?)?;
                Ok(json!({"count":total}))
            }
            _ => Err("الطلب مش معروف.".into()),
        }
    }
}

pub(super) fn configured() -> bool {
    credential::read().is_ok_and(|value| value.is_some())
}

pub(super) mod credential {
    use super::Response;

    #[cfg(any(target_os = "android", target_os = "ios"))]
    fn entry(account: &str) -> Response<keyring_core::Entry> {
        use std::sync::OnceLock;
        static READY: OnceLock<Result<(), String>> = OnceLock::new();
        READY
            .get_or_init(|| {
                #[cfg(target_os = "android")]
                let store = android_native_keyring_store::Store::new();
                #[cfg(target_os = "ios")]
                let store = apple_native_keyring_store::protected::Store::new();
                let store = store.map_err(|_| "مخزن الأمان على الجهاز مش متاح.".to_owned())?;
                keyring_core::set_default_store(store);
                Ok(())
            })
            .clone()?;
        keyring_core::Entry::new("com.baba3bdo.mobile", account)
            .map_err(|_| "مخزن الأمان على الجهاز مش متاح.".into())
    }

    pub(in crate::store) fn device() -> Response<String> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let entry = entry("shop-device")?;
            match entry.get_password() {
                Ok(value) => Ok(value),
                Err(keyring_core::Error::NoEntry) => {
                    let secret = format!(
                        "{}{}",
                        uuid::Uuid::new_v4().simple(),
                        uuid::Uuid::new_v4().simple()
                    );
                    entry
                        .set_password(&secret)
                        .map_err(|_| "تعذر حفظ ربط الجهاز.")?;
                    Ok(secret)
                }
                Err(_) => Err("تعذر فتح ربط الجهاز.".into()),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Err("ربط الأجهزة متاح على الموبايل.".into())
    }

    pub(super) fn read() -> Response<Option<String>> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        match entry("supabase-backup")?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(_) => Err("تعذر قراءة جلسة النسخ من الجهاز.".into()),
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Ok(None)
    }

    pub(super) fn write(token: &str) -> Response<()> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            entry("supabase-backup")?
                .set_password(token)
                .map_err(|_| "تعذر حفظ جلسة النسخ.".into())
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let _ = token;
            Err("حفظ جلسة النسخ متاح على الموبايل.".into())
        }
    }

    pub(super) fn clear() -> Response<()> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        match entry("supabase-backup")?.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(_) => Err("تعذر حذف جلسة النسخ.".into()),
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_round_trips_alongside_legacy_categories() {
        let category = id();
        let mut data = Data {
            categories: vec![Category {
                id: category.clone(),
                name: "كريمات".into(),
                items: vec!["كريم X".into()],
            }],
            ..Data::default()
        };
        inventory::initial(
            &mut data,
            &category,
            "كريم X",
            &json!({"quantity":12}),
            Local::now(),
        )
        .unwrap();
        let mut sync = Sync::default();
        sync.update(&data);
        let movement = sync
            .records
            .iter()
            .find(|record| record.payload.get("inventory_movement").is_some())
            .unwrap();
        assert_eq!(movement.payload["kind"], "category");
        assert_eq!(movement.payload["deleted"], true);
        assert_eq!(unpack(&sync.records).unwrap().inventory.len(), 1);
        let prior_version_records: Vec<_> = sync
            .records
            .iter()
            .filter(|record| record.payload["deleted"] != true)
            .cloned()
            .collect();
        let old_data = unpack(&prior_version_records).unwrap();
        assert_eq!(old_data.categories[0].items, ["كريم X"]);
        assert!(old_data.inventory.is_empty());
        data.inventory.clear();
        sync.update(&data);
        assert!(unpack(&sync.records).unwrap().inventory.is_empty());
    }

    #[test]
    fn tracks_edits_and_reconstructs_records_without_pin() {
        let mut data = Data {
            theme: Some("light".into()),
            ..Data::default()
        };
        let mut sync = Sync::default();
        sync.update(&data);
        assert_eq!(sync.pending(), 1);
        sync.records[0].exported = 1;
        sync.update(&data);
        assert_eq!(sync.pending(), 0);
        data.theme = Some("dark".into());
        sync.update(&data);
        assert_eq!(sync.pending(), 1);
        assert_eq!(sync.records[0].revision, 2);
        assert_eq!(sync.records[0].exported, 1);
        assert_eq!(unpack(&sync.records).unwrap().theme, data.theme);
        assert!(sync.records[0].payload.get("pin").is_none());
    }
}
