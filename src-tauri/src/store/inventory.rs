use super::*;
use std::collections::{BTreeMap, HashMap};

const MAX_QUANTITY: i64 = 1_000_000_000;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Opening,
    Inbound,
    Usage,
    Sale,
    Count,
    Reversal,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Self::Opening | Self::Inbound => "إضافة كمية",
            Self::Usage => "استهلاك داخلي",
            Self::Sale => "بيع للزبون",
            Self::Count => "جرد فعلي",
            Self::Reversal => "حركة ملغية",
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Movement {
    pub(super) id: String,
    pub(super) item: String,
    pub(super) kind: Kind,
    pub(super) quantity: i64,
    pub(super) timestamp: chrono::DateTime<chrono::FixedOffset>,
    pub(super) employee: Option<String>,
    actual: Option<i64>,
    pub(super) reverses: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Product<'a> {
    pub(super) id: String,
    pub(super) category_id: &'a str,
    category: &'a str,
    pub(super) name: &'a str,
    opening: i64,
    pub(super) balance: i64,
    pub(super) retail: Option<i64>,
}

pub(super) fn products(data: &Data) -> impl Iterator<Item = Product<'_>> {
    let mut quantities: HashMap<&str, (i64, i64)> = HashMap::new();
    for entry in &data.inventory {
        let (opening, balance) = quantities.entry(&entry.item).or_default();
        if entry.kind == Kind::Opening {
            *opening += entry.quantity;
        }
        *balance += entry.quantity;
    }
    data.categories.iter().flat_map(move |category| {
        let quantities = &quantities;
        category
            .items
            .iter()
            .map(move |name| {
                let id = product_id(category, name);
                let (opening, balance) = quantities.get(id.as_str()).copied().unwrap_or_default();
                Product {
                    id: id.clone(),
                    category_id: &category.id,
                    category: &category.name,
                    name,
                    opening,
                    balance,
                    retail: billing::price(data, &id).and_then(|(_, retail)| retail),
                }
            })
            .collect::<Vec<_>>()
    })
}

pub(super) fn product_id(category: &Category, name: &str) -> String {
    cloud::stable(&format!("item/{}/{name}", category.id))
}

pub(super) fn catalog(data: &Data) -> Value {
    let employees: Vec<_> = data
        .people
        .iter()
        .filter(|person| person.active)
        .map(|person| json!({"id":person.id,"name":person.name}))
        .collect();
    json!({"products":products(data).collect::<Vec<_>>(),"employees":employees})
}

fn number(value: &Value, minimum: i64) -> Response<i64> {
    value
        .as_i64()
        .filter(|quantity| (minimum..=MAX_QUANTITY).contains(quantity))
        .ok_or_else(|| "اكتب كمية صحيحة من غير كسور.".into())
}

pub(super) fn initial(
    data: &mut Data,
    category: &str,
    name: &str,
    request: &Value,
    now: chrono::DateTime<Local>,
) -> Response<()> {
    let quantity = match request.get("quantity") {
        None => 0,
        Some(value) => number(value, 0)?,
    };
    if quantity == 0 {
        return Ok(());
    }
    let category = data
        .categories
        .iter()
        .find(|candidate| candidate.id == category)
        .ok_or("النوع ده مش موجود.")?;
    data.inventory.push(Movement {
        id: id(),
        item: product_id(category, name),
        kind: Kind::Opening,
        quantity,
        timestamp: now.fixed_offset(),
        employee: None,
        actual: None,
        reverses: None,
        reason: None,
    });
    Ok(())
}

pub(super) fn record(
    data: &mut Data,
    request: &Value,
    reception: bool,
    now: chrono::DateTime<Local>,
) -> Response<()> {
    record_internal(data, request, reception, false, now)
}

pub(super) fn record_for_invoice(
    data: &mut Data,
    request: &Value,
    now: chrono::DateTime<Local>,
) -> Response<()> {
    record_internal(data, request, false, true, now)
}

fn record_internal(
    data: &mut Data,
    request: &Value,
    reception: bool,
    allow_archived: bool,
    now: chrono::DateTime<Local>,
) -> Response<()> {
    let item = field(request, "item")?;
    let balance = products(data)
        .find(|product| product.id == item)
        .ok_or("الصنف ده مش موجود.")?
        .balance;
    let action = if reception {
        request["kind"].as_str().unwrap_or("usage")
    } else {
        field(request, "kind")?
    };
    if reception && !matches!(action, "usage" | "sale") {
        return Err("اختار استخدام داخلي أو بيع للزبون.".into());
    }
    let employee = match request["employee"].as_str() {
        Some(id)
            if data
                .people
                .iter()
                .any(|person| person.id == id && (person.active || allow_archived)) =>
        {
            Some(id.to_owned())
        }
        Some(_) => return Err("اختار موظف موجود.".into()),
        None => None,
    };
    let (kind, quantity, actual, reverses) = match action {
        "inbound" => {
            let kind = if data.inventory.iter().any(|entry| entry.item == item) {
                Kind::Inbound
            } else {
                Kind::Opening
            };
            (kind, number(&request["quantity"], 1)?, None, None)
        }
        "usage" => (Kind::Usage, -number(&request["quantity"], 1)?, None, None),
        "sale" => (Kind::Sale, -number(&request["quantity"], 1)?, None, None),
        "count" => {
            let actual = number(&request["quantity"], 0)?;
            (Kind::Count, actual - balance, Some(actual), None)
        }
        "reverse" => {
            let original = field(request, "original")?;
            let entry = data
                .inventory
                .iter()
                .find(|entry| entry.id == original && entry.item == item)
                .ok_or("الحركة دي مش موجودة.")?;
            if entry.kind == Kind::Reversal
                || data
                    .inventory
                    .iter()
                    .any(|other| other.reverses.as_deref() == Some(original))
            {
                return Err("التراجع عن الحركة دي اتسجّل بالفعل.".into());
            }
            (
                Kind::Reversal,
                -entry.quantity,
                None,
                Some(original.to_owned()),
            )
        }
        _ => return Err("اختار نوع الحركة.".into()),
    };
    let next = balance.checked_add(quantity).ok_or("الكمية كبيرة جدًا.")?;
    if next < 0 {
        return Err("الكمية المطلوبة أكبر من المتبقي.".into());
    }
    if next > MAX_QUANTITY {
        return Err("الكمية كبيرة جدًا.".into());
    }
    let mut timestamp = now.fixed_offset();
    if let Some(previous) = data.inventory.iter().rev().find(|entry| entry.item == item) {
        if previous.timestamp > timestamp {
            return Err("ساعة الجهاز أقدم من آخر حركة للصنف. راجع الوقت وحاول تاني.".into());
        }
        if previous.timestamp == timestamp {
            timestamp += chrono::Duration::nanoseconds(1);
        }
    }
    let reason = request["reason"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if reason.is_some_and(|s| s.chars().count() > 120 || s.chars().any(char::is_control)) {
        return Err("اكتب السبب في ١٢٠ حرف أو أقل.".into());
    }
    data.inventory.push(Movement {
        id: id(),
        item: item.into(),
        kind,
        quantity,
        timestamp,
        employee,
        actual,
        reverses,
        reason: reason.map(str::to_owned),
    });
    Ok(())
}

#[derive(Default, Serialize)]
struct Totals {
    opening: i64,
    inbound: i64,
    usage: i64,
    sale: i64,
    adjustment: i64,
    balance: i64,
}

#[derive(Serialize)]
struct Summary<'a> {
    product: Product<'a>,
    totals: Totals,
}

#[derive(Serialize)]
struct Row<'a> {
    #[serde(flatten)]
    movement: &'a Movement,
    kind_label: &'static str,
    category: &'a str,
    name: &'a str,
    employee_name: Option<&'a str>,
    balance: i64,
    reversible: bool,
}

#[derive(Serialize)]
pub(super) struct Report<'a> {
    from: &'a str,
    to: &'a str,
    summaries: Vec<Summary<'a>>,
    movements: Vec<Row<'a>>,
}

impl Movement {
    pub(super) fn order(&self) -> (chrono::DateTime<chrono::FixedOffset>, &str) {
        (self.timestamp, &self.id)
    }
}

pub(super) fn cancelled(data: &Data) -> BTreeSet<&str> {
    data.inventory
        .iter()
        .filter_map(|row| {
            row.reverses
                .as_deref()
                .map(|original| [original, row.id.as_str()])
        })
        .flatten()
        .collect()
}

pub(super) fn recent(data: &Data, today: &str) -> Value {
    let cancelled = cancelled(data);
    let products: HashMap<_, _> = products(data).map(|p| (p.id, p.name)).collect();
    json!(data
        .inventory
        .iter()
        .rev()
        .filter(|row| matches!(row.kind, Kind::Sale | Kind::Usage)
            && !cancelled.contains(row.id.as_str())
            && row.timestamp.format("%Y-%m-%d").to_string() == today
            && !billing::invoice_movement(data, &row.id))
        .take(12)
        .map(
            |entry| json!({"id":entry.id,"kind":entry.kind,"name":products.get(&entry.item),
            "quantity":-entry.quantity,"at":entry.timestamp})
        )
        .collect::<Vec<_>>())
}

pub(super) fn report<'a>(data: &'a Data, request: &'a Value) -> Response<Report<'a>> {
    let from = field(request, "from")?;
    let to = field(request, "to")?;
    if !valid_date(from) || !valid_date(to) || from > to {
        return Err("اختار تاريخ بداية ونهاية صحيحين.".into());
    }
    let item = request["item"].as_str();
    let catalog: Vec<_> = products(data)
        .filter(|product| item.is_none_or(|id| product.id == id))
        .collect();
    let cancelled = cancelled(data);
    let people: HashMap<_, _> = data
        .people
        .iter()
        .map(|person| (person.id.as_str(), person.name.as_str()))
        .collect();
    let mut sequences: BTreeMap<&str, Vec<&Movement>> = BTreeMap::new();
    for entry in &data.inventory {
        sequences.entry(&entry.item).or_default().push(entry);
    }
    let mut report = Report {
        from,
        to,
        summaries: Vec::new(),
        movements: Vec::new(),
    };
    for product in catalog {
        let mut totals = Totals::default();
        let mut visible = Vec::new();
        for movement in sequences.remove(product.id.as_str()).unwrap_or_default() {
            if cancelled.contains(movement.id.as_str()) {
                continue;
            }
            visible.push(movement);
        }
        for movement in visible {
            let day = movement.timestamp.format("%Y-%m-%d").to_string();
            if day.as_str() > to {
                continue;
            }
            totals.balance += movement.quantity;
            if day.as_str() < from {
                totals.opening += movement.quantity;
                continue;
            }
            match movement.kind {
                Kind::Opening | Kind::Inbound => totals.inbound += movement.quantity,
                Kind::Usage => totals.usage -= movement.quantity,
                Kind::Sale => totals.sale -= movement.quantity,
                Kind::Count | Kind::Reversal => totals.adjustment += movement.quantity,
            }
            report.movements.push(Row {
                movement,
                kind_label: movement.kind.label(),
                category: product.category,
                name: product.name,
                balance: totals.balance,
                employee_name: movement
                    .employee
                    .as_deref()
                    .and_then(|id| people.get(id).copied()),
                reversible: !billing::invoice_movement(data, &movement.id),
            });
        }
        report.summaries.push(Summary { product, totals });
    }
    report
        .movements
        .sort_by(|left, right| right.movement.order().cmp(&left.movement.order()));
    Ok(report)
}

pub(super) fn validate(data: &Data) -> bool {
    let items: BTreeSet<_> = products(data).map(|p| p.id).collect();
    let people: BTreeSet<_> = data.people.iter().map(|p| p.id.as_str()).collect();
    let mut seen = HashMap::<&str, &Movement>::new();
    let mut reversed = BTreeSet::new();
    let mut balances: HashMap<&str, i64> = HashMap::new();
    let mut openings = BTreeSet::new();
    let mut latest = HashMap::new();
    for entry in &data.inventory {
        if !items.contains(&entry.item)
            || Uuid::parse_str(&entry.id).is_err()
            || seen.contains_key(entry.id.as_str())
            || !(-MAX_QUANTITY..=MAX_QUANTITY).contains(&entry.quantity)
            || entry
                .employee
                .as_deref()
                .is_some_and(|id| !people.contains(id))
        {
            return false;
        }
        if latest
            .insert(&entry.item, entry.order())
            .is_some_and(|previous| previous >= entry.order())
        {
            return false;
        }
        let balance = balances.entry(&entry.item).or_default();
        let valid = match entry.kind {
            Kind::Opening => entry.quantity > 0 && openings.insert(&entry.item),
            Kind::Inbound => entry.quantity > 0,
            Kind::Usage | Kind::Sale => entry.quantity < 0,
            Kind::Count => entry
                .actual
                .is_some_and(|actual| actual == *balance + entry.quantity),
            Kind::Reversal => entry.reverses.as_deref().is_some_and(|original| {
                reversed.insert(original)
                    && seen.get(original).is_some_and(|original| {
                        original.item == entry.item
                            && original.kind != Kind::Reversal
                            && original.quantity == -entry.quantity
                    })
            }),
        };
        if !valid
            || (entry.kind != Kind::Count && entry.actual.is_some())
            || (entry.kind != Kind::Reversal && entry.reverses.is_some())
        {
            return false;
        }
        *balance += entry.quantity;
        if !(0..=MAX_QUANTITY).contains(balance) {
            return false;
        }
        seen.insert(&entry.id, entry);
    }
    true
}

pub(super) fn excel(report: &Report<'_>) -> Response<Vec<u8>> {
    use rust_xlsxwriter::{Format, Workbook, XlsxError};
    fn make(report: &Report<'_>) -> Result<Vec<u8>, XlsxError> {
        let mut book = Workbook::new();
        let heading = Format::new()
            .set_bold()
            .set_background_color(0x16273C)
            .set_font_color(0xFFFFFF);
        let summary = book.add_worksheet().set_name("ملخص الجرد")?;
        summary.set_right_to_left(true).set_freeze_panes(2, 0)?;
        summary.set_column_range_width(0, 7, 21)?;
        summary.write_string(0, 0, format!("من {} إلى {}", report.from, report.to))?;
        for (column, label) in [
            "النوع",
            "الصنف",
            "رصيد البداية",
            "إضافة كمية",
            "استخدام داخلي",
            "بيع للزبون",
            "التسويات",
            "رصيد النهاية",
        ]
        .into_iter()
        .enumerate()
        {
            summary.write_string_with_format(1, column as u16, label, &heading)?;
        }
        for (index, line) in report.summaries.iter().enumerate() {
            let row = index as u32 + 2;
            summary.write_string(row, 0, line.product.category)?;
            summary.write_string(row, 1, line.product.name)?;
            let t = &line.totals;
            for (index, value) in [
                t.opening,
                t.inbound,
                t.usage,
                t.sale,
                t.adjustment,
                t.balance,
            ]
            .into_iter()
            .enumerate()
            {
                summary.write_number(row, index as u16 + 2, value as f64)?;
            }
        }
        let movements = book.add_worksheet().set_name("سجل الحركات")?;
        movements.set_right_to_left(true).set_freeze_panes(1, 0)?;
        movements.set_column_range_width(0, 8, 22)?;
        for (column, label) in [
            "اليوم",
            "الساعة",
            "النوع",
            "الصنف",
            "الحركة",
            "الكمية",
            "الرصيد بعدها",
            "الموظف",
            "العدد الفعلي",
        ]
        .into_iter()
        .enumerate()
        {
            movements.write_string_with_format(0, column as u16, label, &heading)?;
        }
        for (index, line) in report.movements.iter().enumerate() {
            let row = index as u32 + 1;
            movements.write_string(
                row,
                0,
                line.movement.timestamp.format("%Y-%m-%d").to_string(),
            )?;
            movements.write_string(
                row,
                1,
                line.movement.timestamp.format("%H:%M:%S").to_string(),
            )?;
            movements.write_string(row, 2, line.category)?;
            movements.write_string(row, 3, line.name)?;
            movements.write_string(row, 4, line.kind_label)?;
            movements.write_number(row, 5, line.movement.quantity as f64)?;
            movements.write_number(row, 6, line.balance as f64)?;
            if let Some(name) = line.employee_name {
                movements.write_string(row, 7, name)?;
            }
            if let Some(actual) = line.movement.actual {
                movements.write_number(row, 8, actual as f64)?;
            }
        }
        book.save_to_buffer()
    }
    make(report).map_err(failure)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn item_history_and_excel_use_the_selected_dates() {
        let now = Local
            .with_ymd_and_hms(2026, 12, 1, 10, 0, 0)
            .single()
            .unwrap();
        let category = id();
        let employee = id();
        let mut data = Data {
            categories: vec![Category {
                id: category.clone(),
                name: "كريمات".into(),
                items: vec!["كريم X".into()],
            }],
            people: vec![Person {
                id: employee.clone(),
                name: "علي".into(),
                barber: true,
                active: true,
                start_min: 600,
                periods: vec![Period {
                    start: "2026-12-01".into(),
                    end: None,
                }],
            }],
            ..Data::default()
        };
        initial(&mut data, &category, "كريم X", &json!({"quantity":12}), now).unwrap();
        let item = product_id(&data.categories[0], "كريم X");
        let next = now + chrono::Duration::days(1) + chrono::Duration::hours(4);
        assert!(record(
            &mut data,
            &json!({"item":item,"quantity":14,"employee":employee}),
            true,
            next
        )
        .is_err());
        record(
            &mut data,
            &json!({"item":item,"quantity":1,"employee":employee}),
            true,
            next,
        )
        .unwrap();
        record(
            &mut data,
            &json!({"item":item,"kind":"count","quantity":10}),
            false,
            next + chrono::Duration::minutes(1),
        )
        .unwrap();
        let adjustment = data.inventory[2].id.clone();
        let reverse = json!({"item":item,"kind":"reverse","original":adjustment});
        record(
            &mut data,
            &reverse,
            false,
            next + chrono::Duration::minutes(2),
        )
        .unwrap();
        assert!(record(
            &mut data,
            &reverse,
            false,
            next + chrono::Duration::minutes(3)
        )
        .is_err());
        assert!(validate(&data));
        let filter = json!({"from":"2026-12-02","to":"2026-12-02"});
        let result = report(&data, &filter).unwrap();
        let totals = &result.summaries[0].totals;
        assert_eq!(
            (
                totals.opening,
                totals.inbound,
                totals.usage,
                totals.adjustment,
                totals.balance
            ),
            (12, 0, 1, 0, 11)
        );
        assert_eq!(result.movements.len(), 1);
        assert_eq!(result.movements[0].employee_name, Some("علي"));
        assert_eq!(result.movements[0].balance, 11);
        let file = excel(&result).unwrap();
        assert_eq!(&file[..4], b"PK\x03\x04");
    }
}
