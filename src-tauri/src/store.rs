#[path = "store/billing.rs"]
mod billing;
#[path = "store/cloud.rs"]
mod cloud;
#[path = "store/inventory.rs"]
mod inventory;
#[path = "store/legacy.rs"]
mod legacy;
#[path = "store/mobile_sync.rs"]
mod mobile_sync;
#[path = "store/operations.rs"]
mod operations;
#[path = "store/pin.rs"]
mod pin;
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, SaltString},
    Argon2, PasswordHasher, PasswordVerifier,
};
use chrono::{Datelike, Local, NaiveDate, Timelike, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    path::Path,
    time::{Duration, Instant},
};
use uuid::Uuid;

type Response<T> = Result<T, String>;

#[derive(Clone, Default, Serialize, Deserialize)]
struct Data {
    people: Vec<Person>,
    bookings: Vec<Booking>,
    shifts: Vec<Shift>,
    categories: Vec<Category>,
    #[serde(default)]
    inventory: Vec<inventory::Movement>,
    theme: Option<String>,
    #[serde(default)]
    services: Vec<billing::Service>,
    #[serde(default)]
    invoices: Vec<billing::Invoice>,
    #[serde(default)]
    prices: Vec<billing::Price>,
    #[serde(default)]
    valuations: Vec<billing::Valuation>,
    #[serde(default)]
    terms: Vec<operations::Terms>,
    #[serde(default)]
    reviews: Vec<operations::Review>,
    #[serde(default)]
    expenses: Vec<operations::Expense>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Person {
    id: String,
    name: String,
    barber: bool,
    active: bool,
    start_min: i64,
    periods: Vec<Period>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Period {
    start: String,
    end: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Booking {
    id: String,
    employee: String,
    name: String,
    phone: String,
    day: String,
    slot: Option<i64>,
    arrived: bool,
    done_min: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Shift {
    employee: String,
    day: String,
    in_at: String,
    in_epoch: i64,
    out_at: Option<String>,
    out_epoch: Option<i64>,
    start_min: i64,
    archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scheduled_minutes: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Category {
    id: String,
    name: String,
    items: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct Backup {
    version: u32,
    saved_at: String,
    data: Data,
}

pub struct Store {
    db: Connection,
    #[cfg(any(target_os = "android", target_os = "ios"))]
    app: tauri::AppHandle,
    token: Option<String>,
    attempts: u8,
    retry_at: Option<Instant>,
    cloud_busy: bool,
    mobile_busy: bool,
    progress: (usize, usize),
    preview: Option<(String, Backup, Option<cloud::Sync>)>,
}

fn id() -> String {
    Uuid::new_v4().to_string()
}
fn failure(_: impl std::fmt::Display) -> String {
    "البيانات ما اتحفظتش أو ما اتقرتش. جرّب تاني.".into()
}
fn field<'a>(request: &'a Value, key: &str) -> Response<&'a str> {
    request[key]
        .as_str()
        .ok_or_else(|| "راجع البيانات اللي دخلتها.".into())
}
fn name(request: &Value) -> Response<String> {
    let name = field(request, "name")?.trim();
    if name.is_empty() || name.chars().count() > 120 || name.chars().any(char::is_control) {
        return Err("اكتب اسم صحيح لحد 120 حرف.".into());
    }
    Ok(name.into())
}
fn valid_date(value: &str) -> bool {
    value.len() == 10 && NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}
fn valid_phone(phone: &str) -> bool {
    phone.len() == 11 && phone.starts_with("01") && phone.bytes().all(|b| b.is_ascii_digit())
}
fn count(data: &Data) -> usize {
    data.people.len()
        + data.bookings.len()
        + data.shifts.len()
        + data.categories.len()
        + data.inventory.len()
        + data.invoices.len()
        + data.categories.iter().map(|c| c.items.len()).sum::<usize>()
}

impl Store {
    pub fn open(
        path: &Path,
        #[cfg(any(target_os = "android", target_os = "ios"))] app: tauri::AppHandle,
    ) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, payload TEXT NOT NULL);")?;
        Ok(Self {
            db,
            #[cfg(any(target_os = "android", target_os = "ios"))]
            app,
            token: None,
            attempts: 0,
            retry_at: None,
            cloud_busy: false,
            mobile_busy: false,
            progress: (0, 0),
            preview: None,
        })
    }

    fn get(&self, key: &str) -> Response<Option<String>> {
        self.db
            .query_row("SELECT payload FROM app_state WHERE key=?1", [key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(failure)
    }

    fn put(&self, key: &str, payload: &str) -> Response<()> {
        self.db.execute("INSERT INTO app_state VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload", params![key, payload])
            .map_err(failure)?;
        Ok(())
    }

    fn unlock(&mut self, request: &Value) -> Response<Value> {
        if self.retry_at.is_some_and(|until| until > Instant::now()) {
            return Err("استنى شوية وحاول تدخل الرقم تاني.".into());
        }
        let pin = field(request, "pin")?;
        if pin.len() != 4 || !pin.bytes().all(|b| b.is_ascii_digit()) {
            return Err("اكتب رقم سري من 4 أرقام.".into());
        }
        if let Some(hash) = self.get("pin")? {
            let hash = PasswordHash::new(&hash).map_err(failure)?;
            if Argon2::default()
                .verify_password(pin.as_bytes(), &hash)
                .is_err()
            {
                self.attempts += 1;
                if self.attempts >= 5 {
                    self.retry_at = Some(Instant::now() + Duration::from_secs(60));
                    self.attempts = 0;
                }
                return Err("الرقم السري غلط.".into());
            }
        } else {
            if pin == "0000" {
                return Err("اختار رقم سري غير 0000.".into());
            }
            let salt = SaltString::generate(&mut OsRng);
            let hash = Argon2::default()
                .hash_password(pin.as_bytes(), &salt)
                .map_err(failure)?;
            self.put("pin", &hash.to_string())?;
        }
        self.attempts = 0;
        self.retry_at = None;
        self.preview = None;
        let token = id();
        self.token = Some(token.clone());
        Ok(json!({"token": token}))
    }

    pub fn dispatch(&mut self, request: Value, token: Option<&str>) -> Response<Value> {
        let action = field(&request, "action")?;
        let viewer = self.get("mobile_role")?.as_deref() == Some("viewer");
        if viewer
            && !matches!(
                action,
                "lock"
                    | "unlock"
                    | "pin_reset"
                    | "pin_update"
                    | "pin_settings"
                    | "view"
                    | "manager"
                    | "invoice_show"
                    | "stock_catalog"
                    | "stock_report"
                    | "stock_excel"
                    | "stock_receipt"
                    | "report"
                    | "financial_report"
                    | "backup_status"
            )
        {
            return Err("الجهاز ده للمتابعة. التسجيل من تابلت المحل.".into());
        }

        if action == "lock" {
            self.token = None;
            self.preview = None;
            return Ok(Value::Null);
        }
        if action == "unlock" {
            return self.unlock(&request);
        }
        if action == "pin_reset" {
            return self.pin_reset(&request);
        }
        if !matches!(
            action,
            "view"
                | "theme"
                | "book"
                | "booking_action"
                | "booking_reorder"
                | "shift"
                | "call"
                | "stock_catalog"
                | "stock_use"
                | "checkout_catalog"
                | "invoice_issue"
                | "invoice_show"
                | "expense_add"
                | "stock_recent"
                | "stock_receipt"
                | "stock_undo"
                | "booking_delete"
        ) && (token.is_none() || token != self.token.as_deref())
        {
            return Err("ادخل الرقم السري للإدارة الأول.".into());
        }
        let now = Local::now();
        let today = now.format("%Y-%m-%d").to_string();
        let minute = i64::from(now.hour() * 60 + now.minute());
        let mut data = self.load_data()?;
        match action {
            "pin_update" => return self.pin_update(&request),
            "pin_settings" => return Ok(json!({"recovery": self.get("recovery_pin")?.is_some()})),
            "checkout_catalog" => return Ok(billing::catalog(&data)),
            "invoice_issue" => {
                let invoice = billing::issue(&mut data, &request, now)?;
                self.save(&data)?;
                return Ok(invoice);
            }
            "expense_add" => {
                let expense = operations::add_expense(&mut data, &request, now)?;
                self.save(&data)?;
                return Ok(json!(expense));
            }
            "deletion_summary" => return operations::deletion_summary(&data, &request),
            "booking_delete" | "delete" => {
                let manager = token.is_some() && token == self.token.as_deref();
                let mut input = request.clone();
                if action == "booking_delete" {
                    input["kind"] = json!("booking");
                }
                operations::delete(&mut data, &input, now, manager)?;
            }
            "employee_terms" => operations::save_terms(&mut data, &request, &today)?,
            "attendance_review" => operations::review(&mut data, &request, &today)?,
            "stock_recent" => return Ok(inventory::recent(&data, &today)),
            "stock_receipt" => return billing::sale_receipt(&data, field(&request, "id")?),
            "stock_undo" => {
                let key = field(&request, "id")?;
                let entry = data
                    .inventory
                    .iter()
                    .find(|row| row.id == key)
                    .ok_or("الحركة دي مش موجودة.")?;
                let day = entry.timestamp.format("%Y-%m-%d").to_string();
                if !matches!(entry.kind, inventory::Kind::Sale | inventory::Kind::Usage)
                    || day != today
                    || billing::invoice_movement(&data, key)
                {
                    return Err("الحركة دي بتتراجع من الإدارة.".into());
                }
                let undo = json!({"item":entry.item,"kind":"reverse","original":key});
                inventory::record(&mut data, &undo, false, now)?;
                billing::movement(&mut data, &undo, None, false)?;
            }
            "invoice_show" => return billing::show(&data, &request),
            "invoice_void" => billing::void(&mut data, &request, now)?,
            "service_save" => billing::service(&mut data, &request)?,
            "stock_price" => billing::update_price(&mut data, &request)?,
            "financial_report" => return billing::financial(&data, &request),
            "view" => {
                let day = field(&request, "day")?;
                if !valid_date(day) {
                    return Err("اختار يوم صحيح.".into());
                }
                let bookings: Vec<_> = data.bookings.iter().filter(|b| b.day == day).collect();
                let barbers: Vec<_> = data
                    .people
                    .iter()
                    .filter(|p| {
                        p.barber && (p.active || bookings.iter().any(|b| b.employee == p.id))
                    })
                    .collect();
                let staff: Vec<_> = data
                    .people
                    .iter()
                    .filter(|p| p.active)
                    .map(|p| {
                        let shift = data.shifts.iter().rev().find(|s| {
                            s.employee == p.id
                                && (s.day == today || (!s.archived && s.out_at.is_none()))
                        });
                        json!({"id":p.id,"name":p.name,"shift":shift})
                    })
                    .collect();
                return Ok(
                    json!({"viewer":viewer,"bookings":bookings,"barbers":barbers,"staff":staff,"has_pin":self.get("pin")?.is_some(),"has_recovery":self.get("recovery_pin")?.is_some(),"invoices":bookings.iter().filter_map(|b| billing::active_invoice(&data,&b.id).map(|invoice|(b.id.clone(),invoice))).collect::<std::collections::BTreeMap<_,_>>(),"theme":data.theme.as_deref().unwrap_or("system")}),
                );
            }
            "theme" => {
                let theme = field(&request, "theme")?;
                if !matches!(theme, "system" | "light" | "dark") {
                    return Err("اختار لون صحيح.".into());
                }
                data.theme = Some(theme.into());
            }
            "call" => {
                let phone = field(&request, "phone")?;
                if !valid_phone(phone) {
                    return Err("رقم الموبايل مش صحيح.".into());
                }
                #[cfg(any(target_os = "android", target_os = "ios"))]
                {
                    use tauri_plugin_opener::OpenerExt;
                    self.app
                        .opener()
                        .open_url(format!("tel:{phone}"), None::<&str>)
                        .map_err(|_| "الجهاز ده مش قادر يفتح تطبيق الاتصال.")?;
                }
                return Ok(Value::Null);
            }
            "book" => {
                let employee = field(&request, "employee")?;
                let day = field(&request, "day")?;
                let phone = field(&request, "phone")?;
                let slot = match &request["slot"] {
                    Value::Null => None,
                    value => Some(
                        value
                            .as_i64()
                            .filter(|n| (600..=1320).contains(n) && n % 30 == 0)
                            .ok_or("اختار ميعاد صحيح.")?,
                    ),
                };
                if !valid_date(day) || !valid_phone(phone) {
                    return Err("راجع رقم الموبايل وتاريخ الحجز.".into());
                }
                if !data
                    .people
                    .iter()
                    .any(|p| p.id == employee && p.active && p.barber)
                {
                    return Err("اختار حلّاق موجود.".into());
                }
                data.bookings.push(Booking {
                    id: id(),
                    employee: employee.into(),
                    name: name(&request)?,
                    phone: phone.into(),
                    day: day.into(),
                    slot,
                    arrived: false,
                    done_min: None,
                });
            }
            "booking_reorder" => reorder_booking(&mut data, &request)?,
            "booking_action" => {
                let booking_id = field(&request, "id")?;
                if request["change"] == "undo"
                    && billing::active_invoice(&data, booking_id).is_some()
                {
                    return Err("الغِ الفاتورة من جرد اليوم الأول.".into());
                }
                let booking = data
                    .bookings
                    .iter_mut()
                    .find(|b| b.id == booking_id)
                    .ok_or("الحجز ده مش موجود.")?;
                match field(&request, "change")? {
                    "arrive" if booking.slot.is_some() && booking.done_min.is_none() => {
                        booking.arrived = true
                    }
                    "finish"
                        if booking.done_min.is_none()
                            && (booking.slot.is_none() || booking.arrived) =>
                    {
                        booking.done_min = Some(minute);
                        booking.arrived = true;
                    }
                    "undo" if booking.done_min.is_some() => booking.done_min = None,
                    _ => return Err("حالة الحجز اتغيرت. حدّث الشاشة.".into()),
                }
            }
            "shift" => {
                let employee = field(&request, "employee")?;
                let person = data
                    .people
                    .iter()
                    .find(|p| p.id == employee && p.active)
                    .ok_or("الموظف ده مش موجود.")?;
                let open = data
                    .shifts
                    .iter_mut()
                    .rev()
                    .find(|s| s.employee == employee && s.out_at.is_none() && !s.archived);
                match field(&request, "change")? {
                    "check_out" => {
                        let shift = open.ok_or("سجّل حضورك الأول.")?;
                        if now.timestamp() < shift.in_epoch {
                            return Err("راجع ساعة الجهاز.".into());
                        }
                        shift.out_at = Some(now.to_rfc3339());
                        shift.out_epoch = Some(now.timestamp());
                    }
                    "check_in" => {
                        if open.is_some()
                            || data
                                .shifts
                                .iter()
                                .any(|s| s.employee == employee && s.day == today)
                        {
                            return Err("الحضور متسجّل بالفعل.".into());
                        }
                        let terms = operations::terms(&data, person, &today);
                        data.shifts.push(Shift {
                            employee: employee.into(),
                            day: today,
                            in_at: now.to_rfc3339(),
                            in_epoch: now.timestamp(),
                            out_at: None,
                            out_epoch: None,
                            start_min: terms.start,
                            archived: false,
                            scheduled_minutes: Some(terms.minutes),
                        });
                    }
                    _ => return Err("راجع نوع تسجيل الحضور.".into()),
                }
            }
            "manager" => {
                return Ok(
                    json!({"people":data.people,"categories":data.categories,"stock":inventory::catalog(&data)["products"],"services":data.services,"prices":data.prices,"barber_totals":billing::barber_totals(&data,now.year(),now.month()),"employee_terms":data.people.iter().map(|p|(p.id.clone(),operations::terms(&data,p,&today))).collect::<std::collections::BTreeMap<_,_>>()}),
                )
            }
            "stock_catalog" => return Ok(inventory::catalog(&data)),
            "stock_use" | "stock_record" => {
                inventory::record(&mut data, &request, action == "stock_use", now)?;
                billing::movement(&mut data, &request, None, false)?;
                let entry = data.inventory.last().ok_or("الحركة ما اتسجلتش.")?;
                let balance = inventory::products(&data)
                    .find(|product| product.id == entry.item)
                    .map(|p| p.balance);
                let result = json!({"id":entry.id,"balance":balance});
                self.save(&data)?;
                return Ok(result);
            }
            "stock_report" => {
                return serde_json::to_value(inventory::report(&data, &request)?).map_err(failure)
            }
            "stock_excel" => {
                use std::io::Write;
                let report = inventory::report(&data, &request)?;
                let workbook = inventory::excel(&report)?;
                let Some(mut file) = self.pick_file(Some(("baba-3bdo-stock.xlsx", "xlsx")))? else {
                    return Ok(Value::Null);
                };
                file.write_all(&workbook).map_err(failure)?;
                file.sync_all().map_err(failure)?;
                return Ok(json!(true));
            }
            "add_employee" => {
                let name = name(&request)?;
                if data.people.iter().any(|p| p.name == name) {
                    return Err("الاسم ده موجود. اكتب اسم تاني أو رجّع الموظف.".into());
                }
                let start_min = request["start_min"]
                    .as_i64()
                    .filter(|n| (0..1440).contains(n))
                    .ok_or("اختار ميعاد الشغل.")?;
                let barber = request["barber"].as_bool().ok_or("اختار وظيفة الموظف.")?;
                data.people.push(Person {
                    id: id(),
                    name,
                    barber,
                    active: true,
                    start_min,
                    periods: vec![Period {
                        start: today,
                        end: None,
                    }],
                });
            }
            "employee_active" => {
                let employee = field(&request, "id")?;
                let active = request["active"].as_bool().ok_or("راجع حالة الموظف.")?;
                let person = data
                    .people
                    .iter_mut()
                    .find(|p| p.id == employee)
                    .ok_or("الموظف ده مش موجود.")?;
                if active != person.active {
                    person.active = active;
                    if active {
                        person.periods.push(Period {
                            start: today,
                            end: None,
                        });
                    } else {
                        if let Some(period) = person.periods.last_mut() {
                            period.end = Some(today);
                        }
                        for shift in data
                            .shifts
                            .iter_mut()
                            .filter(|s| s.employee == employee && s.out_at.is_none())
                        {
                            shift.archived = true;
                        }
                    }
                }
            }
            "add_category" => {
                let name = name(&request)?;
                if data.categories.iter().any(|c| c.name == name) {
                    return Err("النوع ده موجود.".into());
                }
                data.categories.push(Category {
                    id: id(),
                    name,
                    items: Vec::new(),
                });
            }
            "add_item" => {
                let category_id = field(&request, "category")?;
                let item = name(&request)?;
                let category = data
                    .categories
                    .iter_mut()
                    .find(|c| c.id == category_id)
                    .ok_or("النوع ده مش موجود.")?;
                if category.items.contains(&item) {
                    return Err("الصنف ده موجود.".into());
                }
                category.items.push(item.clone());
                let item_id = inventory::product_id(category, &item);
                if !request["purchase"].is_null() || !request["retail"].is_null() {
                    billing::update_price(
                        &mut data,
                        &json!({"item":item_id,"purchase":request["purchase"],"retail":request["retail"]}),
                    )?;
                }
                let before = data.inventory.len();
                inventory::initial(&mut data, category_id, &item, &request, now)?;
                if data.inventory.len() > before {
                    billing::movement(&mut data, &request, None, false)?;
                }
            }
            "report" => return report(&data, &request, &today),
            "backup_status" => {
                let sync = self.sync(&data)?;
                let last_result = self.get("last_cloud_result")?;
                return Ok(json!({
                    "local":{"pending":sync.pending(),"last_export":sync.last_export,"last_result":last_result,"counts":{
                        "booking":data.bookings.len(),"employee":data.people.len(),"attendance":data.shifts.len(),
                        "period":data.people.iter().map(|p| p.periods.len()).sum::<usize>(),"category":data.categories.len(),
                        "item":data.categories.iter().map(|c| c.items.len()).sum::<usize>(),"settings":usize::from(data.theme.is_some()),"inventory":data.inventory.len(),"invoice":data.invoices.len(),"service":data.services.len()
                    }},"progress":{"active":self.cloud_busy,"total":self.progress.0,"staged":self.progress.1},"recovery_mode":false,"cloud_configured":cloud::configured()
                }));
            }
            "local_create" => {
                let Some(mut file) = self.pick_file(Some(("baba-3bdo-backup.json", "json")))?
                else {
                    return Ok(Value::Null);
                };
                let backup = Backup {
                    version: 1,
                    saved_at: Utc::now().to_rfc3339(),
                    data,
                };
                serde_json::to_writer(&mut file, &backup).map_err(failure)?;
                file.sync_all().map_err(failure)?;
                return Ok(json!(true));
            }
            "local_preview" => {
                self.preview = None;
                let Some(file) = self.pick_file(None)? else {
                    return Ok(Value::Null);
                };
                let backup: Backup =
                    serde_json::from_slice(&read_backup(file)?).map_err(failure)?;
                validate_backup(&backup)?;
                let preview = id();
                let result = json!({"id":preview,"from_cloud":false,"saved_at":backup.saved_at,"count":count(&backup.data),"pending":count(&data)});
                self.preview = Some((preview, backup, None));
                return Ok(result);
            }
            "preview_cancel" => {
                self.preview = None;
                return Ok(Value::Null);
            }
            "restore" => {
                if self.cloud_busy || self.mobile_busy {
                    return Err("استنى لما المزامنة تخلص.".into());
                }
                let preview_id = field(&request, "preview_id")?;
                let (_, backup, remote_sync) = self
                    .preview
                    .as_ref()
                    .filter(|(id, _, _)| id == preview_id)
                    .ok_or("اختار النسخة تاني.")?;
                let before = serde_json::to_string(&Backup {
                    version: 1,
                    saved_at: Utc::now().to_rfc3339(),
                    data: data.clone(),
                })
                .map_err(failure)?;
                let after = serde_json::to_string(&backup.data).map_err(failure)?;
                let sync_payload = if let Some(remote) = remote_sync {
                    serde_json::to_string(remote).map_err(failure)?
                } else {
                    let mut sync = self.sync(&data)?;
                    sync.update(&backup.data);
                    serde_json::to_string(&sync).map_err(failure)?
                };
                let tx = self.db.transaction().map_err(failure)?;
                tx.execute(
                    "INSERT INTO app_state VALUES (?1,?2)",
                    params![format!("recovery-{}", id()), before],
                )
                .map_err(failure)?;
                tx.execute("INSERT INTO app_state VALUES ('data',?1) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload", [after]).map_err(failure)?;
                tx.execute("INSERT INTO app_state VALUES ('sync',?1) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload", [sync_payload]).map_err(failure)?;
                tx.execute("INSERT INTO app_state VALUES ('mobile_dirty','1') ON CONFLICT(key) DO UPDATE SET payload='1'",[]).map_err(failure)?;
                tx.commit().map_err(failure)?;
                self.preview = None;
                return Ok(Value::Null);
            }
            "legacy_import" => {
                let Some(file) = self.pick_file(None)? else {
                    return Ok(Value::Null);
                };
                let value: Value = serde_json::from_slice(&read_backup(file)?).map_err(failure)?;
                let added = legacy::import(&mut data, &value)?;
                self.save(&data)?;
                return Ok(json!(added));
            }
            _ => return Err("الطلب ده مش معروف.".into()),
        }
        self.save(&data)?;
        Ok(Value::Null)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    fn pick_file(&self, output: Option<(&str, &str)>) -> Response<Option<std::fs::File>> {
        use tauri_plugin_dialog::DialogExt;
        use tauri_plugin_fs::{FsExt, OpenOptions};
        let picker = self.app.dialog().file();
        let path = match output {
            Some((filename, extension)) => picker
                .add_filter("BABA 3BDO", &[extension])
                .set_file_name(filename)
                .blocking_save_file(),
            None => picker
                .add_filter("BABA 3BDO", &["json"])
                .blocking_pick_file(),
        };
        let save = output.is_some();
        let mut options = OpenOptions::new();
        options.read(!save).write(save).truncate(save);
        path.map(|path| self.app.fs().open(path, options).map_err(failure))
            .transpose()
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    fn pick_file(&self, _output: Option<(&str, &str)>) -> Response<Option<std::fs::File>> {
        Err("اختيار الملفات متاح على نسخة الموبايل.".into())
    }

    fn load_data(&self) -> Response<Data> {
        let mut data: Data = self
            .get("data")?
            .map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(failure)?
            .unwrap_or_default();
        billing::seed(&mut data);
        Ok(data)
    }

    fn save(&mut self, data: &Data) -> Response<()> {
        let sync = self.sync(data)?;
        let tx = self.db.transaction().map_err(failure)?;
        for (key, payload) in [
            ("data", serde_json::to_string(data)),
            ("sync", serde_json::to_string(&sync)),
            ("mobile_dirty", Ok("1".to_owned())),
        ] {
            tx.execute("INSERT INTO app_state VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload", params![key,payload.map_err(failure)?]).map_err(failure)?;
        }
        tx.commit().map_err(failure)
    }
}

fn reorder_booking(data: &mut Data, request: &Value) -> Response<()> {
    let id = field(request, "id")?;
    let target_id = field(request, "target")?;
    let day = field(request, "day")?;
    let employee = request["employee"].as_str();
    let in_scope = |booking: &Booking| {
        booking.day == day && employee.is_none_or(|selected| booking.employee == selected)
    };
    let locate = |booking_id| {
        data.bookings
            .iter()
            .position(|booking| booking.id == booking_id && in_scope(booking))
            .ok_or_else(|| "الحجز اتغيّر. حدّث الشاشة وجرّب تاني.".to_owned())
    };
    let source_index = locate(id)?;
    let target_index = locate(target_id)?;
    if source_index == target_index {
        return Ok(());
    }
    let source = &data.bookings[source_index];
    let target = &data.bookings[target_index];
    let can_move = |booking: &Booking| {
        booking.done_min.is_none() && billing::active_invoice(data, &booking.id).is_none()
    };
    if !can_move(source) || !can_move(target) {
        return Err("اختار حجزين لسه ما خلصوش.".into());
    }
    match (source.slot, target.slot) {
        (None, None) => {
            let placement = field(request, "placement")?;
            if !matches!(placement, "before" | "after") {
                return Err("اختار مكان في الدور.".into());
            }
            // A filtered move keeps the slots occupied by other barbers' bookings in place.
            let indices: Vec<_> = (source_index.min(target_index)..=source_index.max(target_index))
                .filter(|&index| {
                    let booking = &data.bookings[index];
                    in_scope(booking) && booking.slot.is_none() && can_move(booking)
                })
                .collect();
            if source_index < target_index {
                let end = indices.len() - usize::from(placement == "before");
                for pair in indices[..end].windows(2) {
                    data.bookings.swap(pair[0], pair[1]);
                }
            } else {
                let start = usize::from(placement == "after");
                for pair in indices[start..].windows(2).rev() {
                    data.bookings.swap(pair[0], pair[1]);
                }
            }
        }
        (Some(source_slot), Some(target_slot)) => {
            if Some(source_slot) != request["slot"].as_i64()
                || Some(target_slot) != request["target_slot"].as_i64()
            {
                return Err("المعاد اتغيّر. حدّث الشاشة وراجع الساعتين تاني.".into());
            }
            if source_slot == target_slot {
                return Ok(());
            }
            let conflict = data.bookings.iter().any(|booking| {
                booking.day == day
                    && booking.id != id
                    && booking.id != target_id
                    && ((booking.employee == source.employee && booking.slot == Some(target_slot))
                        || (booking.employee == target.employee && booking.slot == Some(source_slot)))
            });
            if conflict {
                return Err("في حجز تاني لنفس الحلاق في المعاد الجديد.".into());
            }
            data.bookings[source_index].slot = Some(target_slot);
            data.bookings[target_index].slot = Some(source_slot);
        }
        _ => return Err("اختار حجز من نفس القايمة.".into()),
    }
    Ok(())
}

fn read_backup(file: std::fs::File) -> Response<Vec<u8>> {
    use std::io::Read;
    const MAX_BYTES: usize = 64 * 1024 * 1024;
    let mut contents = Vec::new();
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut contents)
        .map_err(failure)?;
    if contents.len() > MAX_BYTES {
        return Err("حجم ملف النسخة كبير.".into());
    }
    Ok(contents)
}

fn validate_backup(backup: &Backup) -> Response<()> {
    let data = &backup.data;
    let mut employees = BTreeSet::new();
    let mut bookings = BTreeSet::new();
    let mut shifts = BTreeSet::new();
    let mut categories = BTreeSet::new();
    let valid_name = |name: &str| {
        !name.trim().is_empty()
            && name.chars().count() <= 120
            && !name.chars().any(char::is_control)
    };
    let valid_minute = |minute: i64| (0..1440).contains(&minute);
    let valid = backup.version == 1
        && chrono::DateTime::parse_from_rfc3339(&backup.saved_at).is_ok()
        && matches!(
            data.theme.as_deref(),
            None | Some("system" | "light" | "dark")
        )
        && data.people.iter().all(|p| {
            employees.insert(&p.id)
                && Uuid::parse_str(&p.id).is_ok()
                && valid_name(&p.name)
                && valid_minute(p.start_min)
                && !p.periods.is_empty()
                && p.periods.iter().all(|period| {
                    valid_date(&period.start)
                        && period
                            .end
                            .as_ref()
                            .is_none_or(|end| valid_date(end) && end >= &period.start)
                })
        })
        && data.bookings.iter().all(|b| {
            bookings.insert(&b.id)
                && Uuid::parse_str(&b.id).is_ok()
                && data.people.iter().any(|p| p.id == b.employee && p.barber)
                && valid_date(&b.day)
                && valid_name(&b.name)
                && valid_phone(&b.phone)
                && b.slot.is_none_or(valid_minute)
                && b.done_min.is_none_or(valid_minute)
        })
        && data.shifts.iter().all(|s| {
            shifts.insert((&s.employee, &s.day))
                && employees.contains(&s.employee)
                && valid_date(&s.day)
                && valid_minute(s.start_min)
                && chrono::DateTime::parse_from_rfc3339(&s.in_at).is_ok_and(|time| {
                    time.timestamp() == s.in_epoch && time.format("%Y-%m-%d").to_string() == s.day
                })
                && match (&s.out_at, s.out_epoch) {
                    (None, None) => true,
                    (Some(value), Some(epoch)) => {
                        epoch >= s.in_epoch
                            && chrono::DateTime::parse_from_rfc3339(value)
                                .is_ok_and(|time| time.timestamp() == epoch)
                    }
                    _ => false,
                }
        })
        && data.categories.iter().all(|c| {
            categories.insert(&c.id)
                && Uuid::parse_str(&c.id).is_ok()
                && valid_name(&c.name)
                && c.items.iter().all(|item| valid_name(item))
        });
    if valid && inventory::validate(data) && billing::validate(data) && operations::validate(data) {
        Ok(())
    } else {
        Err("ملف النسخة مش متوافق أو فيه بيانات غير صحيحة.".into())
    }
}

fn report(data: &Data, request: &Value, today: &str) -> Response<Value> {
    let year = request["year"]
        .as_i64()
        .filter(|year| (1..=9998).contains(year))
        .ok_or("اختار سنة صحيحة.")? as i32;
    let month = request["month"]
        .as_u64()
        .filter(|month| (1..=12).contains(month))
        .ok_or("اختار شهر صحيح.")? as u32;
    let first = NaiveDate::from_ymd_opt(year, month, 1).ok_or("اختار تاريخ صحيح.")?;
    let dates = first
        .iter_days()
        .take_while(|date| date.month() == month)
        .map(|date| date.format("%Y-%m-%d").to_string())
        .filter(|date| date.as_str() <= today)
        .collect::<Vec<_>>();
    let mut people = Vec::new();
    for person in &data.people {
        if request["employee"]
            .as_str()
            .is_some_and(|employee| employee != person.id)
        {
            continue;
        }
        let (mut present, mut absent, mut late, mut worked, mut overtime) = (0, 0, 0, 0, 0);
        let mut days = Vec::new();
        for date in dates.iter().map(String::as_str) {
            let review = data
                .reviews
                .iter()
                .find(|row| row.employee == person.id && row.day == date);
            if let Some(shift) = data
                .shifts
                .iter()
                .find(|s| s.employee == person.id && s.day == date)
            {
                present += 1;
                let time = chrono::DateTime::parse_from_rfc3339(&shift.in_at).map_err(failure)?;
                let delay = (i64::from(time.hour() * 60 + time.minute()) - shift.start_min).max(0);
                late += delay;
                worked += shift
                    .out_epoch
                    .map_or(0, |out| (out - shift.in_epoch).max(0) / 60);
                let extra = operations::overtime(shift, person, data);
                overtime += extra;
                days.push(json!({"date":date,"shift":shift,"late":delay,"overtime":extra,"review":review}));
            } else if date < today
                && person.periods.iter().any(|p| {
                    p.start.as_str() <= date && p.end.as_deref().is_none_or(|end| date < end)
                })
            {
                absent += 1;
                days.push(json!({"date":date,"shift":null,"late":0,"review":review}));
            }
        }
        let bookings = if person.barber {
            billing::barber_bookings(data, &person.id, year, month)
        } else {
            Vec::new()
        };
        let completed = bookings.iter().filter(|b| !b["done"].is_null()).count();
        if person.active || !days.is_empty() || !bookings.is_empty() {
            people.push(json!({"id":person.id,"name":person.name,"present":present,"absent":absent,"late":late,"worked":worked,"overtime":overtime,"days":days,"barber":person.barber,"completed":completed,"bookings":bookings}));
        }
    }
    Ok(json!({"people": people}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_booking(name: &str, employee: &str, day: &str, slot: Option<i64>) -> Booking {
        Booking {
            id: id(),
            employee: employee.into(),
            name: name.into(),
            phone: "01000000000".into(),
            day: day.into(),
            slot,
            arrived: false,
            done_min: None,
        }
    }

    #[test]
    fn filtered_queue_move_survives_reopen_and_keeps_other_bookings_in_place() {
        let directory = std::env::temp_dir().join(id());
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("test.sqlite");
        let mut store = Store::open(&path).unwrap();
        let day = "2026-12-01";
        let primary = id();
        let other = id();
        let first = test_booking("علي", &primary, day, None);
        let second = test_booking("محمد", &primary, day, None);
        let hidden = test_booking("كريم", &other, day, None);
        let tomorrow = test_booking("أحمد", &primary, "2026-12-02", None);
        let mut finished = test_booking("حسن", &primary, day, None);
        finished.done_min = Some(600);
        let saved = json!({"people":[],"bookings":[first,hidden,tomorrow,finished,second],"shifts":[],"categories":[],"theme":null});
        store.put("data", &saved.to_string()).unwrap();
        let move_request = json!({"action":"booking_reorder","id":first.id,"target":second.id,
            "day":day,"employee":primary,"placement":"after"});
        store.dispatch(move_request.clone(), None).unwrap();
        store.dispatch(move_request.clone(), None).unwrap();
        let mut invalid = move_request.clone();
        invalid["target"] = json!(finished.id);
        assert!(store.dispatch(invalid, None).is_err());
        assert_eq!(store.get("mobile_dirty").unwrap().as_deref(), Some("1"));
        drop(store);

        let mut reopened = Store::open(&path).unwrap();
        let records = json!(reopened.load_data().unwrap().bookings);
        assert_eq!(records, json!([second,hidden,tomorrow,finished,first]));
        reopened.put("mobile_role", "viewer").unwrap();
        assert!(reopened.dispatch(move_request, None).is_err());
        drop(reopened);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn appointment_swap_checks_conflicts_and_stale_times_before_changing_either_booking() {
        let mut store = Store::open(Path::new(":memory:")).unwrap();
        let day = "2026-12-01";
        let primary = id();
        let other = id();
        let first = test_booking("علي", &primary, day, Some(600));
        let second = test_booking("محمد", &other, day, Some(630));
        let blocker = test_booking("كريم", &primary, day, Some(630));
        let mut data = Data {
            bookings: vec![first.clone(), second.clone(), blocker],
            ..Data::default()
        };
        store.save(&data).unwrap();
        let request = json!({"action":"booking_reorder","id":first.id,"target":second.id,
            "day":day,"slot":600,"target_slot":630});
        assert!(store.dispatch(request.clone(), None).is_err());
        assert_eq!(json!(store.load_data().unwrap().bookings), json!(data.bookings));

        data.bookings.pop();
        store.save(&data).unwrap();
        store.dispatch(request.clone(), None).unwrap();
        assert!(store.dispatch(request, None).is_err());
        let mut first = first;
        let mut second = second;
        first.slot = Some(630);
        second.slot = Some(600);
        assert_eq!(json!(store.load_data().unwrap().bookings), json!([first,second]));
    }

    #[test]
    fn booking_and_staff_persist_with_manager_access_control() {
        let directory = std::env::temp_dir().join(id());
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("test.sqlite");
        let mut store = Store::open(&path).unwrap();
        let create =
            json!({"action":"add_employee","name":"موظف تجريبي","barber":true,"start_min":600});
        assert!(store.dispatch(create.clone(), None).is_err());
        let session = store
            .dispatch(json!({"action":"unlock","pin":"1234"}), None)
            .unwrap();
        let token = session["token"].as_str().unwrap();
        store.dispatch(create, Some(token)).unwrap();
        let day = Local::now().format("%Y-%m-%d").to_string();
        let view = json!({"action":"view","day":day});
        let initial = store.dispatch(view.clone(), None).unwrap();
        let employee = initial["barbers"][0]["id"].as_str().unwrap();
        store.dispatch(json!({"action":"book","employee":employee,"name":"زبون تجريبي","phone":"01000000000","day":day,"slot":600}), None).unwrap();
        store
            .dispatch(
                json!({"action":"shift","employee":employee,"change":"check_in"}),
                None,
            )
            .unwrap();
        assert!(store
            .dispatch(
                json!({"action":"shift","employee":employee,"change":"check_in"}),
                None
            )
            .is_err());
        drop(store);
        let mut reopened = Store::open(&path).unwrap();
        let after = reopened.dispatch(view, None).unwrap();
        assert_eq!(after["bookings"][0]["employee"], employee);
        assert_eq!(after["staff"][0]["shift"]["day"], day);
        assert_eq!(after["has_pin"], true);
        assert!(reopened
            .dispatch(json!({"action":"manager"}), Some(token))
            .is_err());
        drop(reopened);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
