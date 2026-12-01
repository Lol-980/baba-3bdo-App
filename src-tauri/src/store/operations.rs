use super::*;
use chrono::{DateTime, FixedOffset};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Terms {
    pub(super) employee: String,
    pub(super) effective: String,
    pub(super) start: i64,
    pub(super) minutes: i64,
    target: Option<u32>,
    salary: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Review {
    pub(super) employee: String,
    pub(super) day: String,
    approved: bool,
    excuse: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Expense {
    pub(super) id: String,
    name: String,
    amount: i64,
    at: DateTime<FixedOffset>,
}

pub(super) fn terms(data: &Data, person: &Person, day: &str) -> Terms {
    data.terms
        .iter()
        .filter(|row| row.employee == person.id && row.effective.as_str() <= day)
        .max_by_key(|row| &row.effective)
        .cloned()
        .unwrap_or_else(|| Terms {
            employee: person.id.clone(),
            effective: person
                .periods
                .first()
                .map(|p| p.start.clone())
                .unwrap_or_default(),
            start: person.start_min,
            minutes: 720,
            target: None,
            salary: None,
        })
}

pub(super) fn save_terms(data: &mut Data, request: &Value, day: &str) -> Response<()> {
    let employee = field(request, "id")?;
    let person = data
        .people
        .iter()
        .find(|p| p.id == employee)
        .ok_or("الموظف ده مش موجود.")?;
    let start = request["start"]
        .as_i64()
        .filter(|v| (0..1440).contains(v))
        .ok_or("اختار ميعاد بداية صحيح.")?;
    let minutes = request["minutes"]
        .as_i64()
        .filter(|v| (30..=1440).contains(v))
        .ok_or("اكتب عدد ساعات من نص ساعة لـ٢٤ ساعة.")?;
    let target = match request["target"].as_u64() {
        Some(value) if person.barber && value <= 100_000 => Some(value as u32),
        _ if request["target"].is_null() => None,
        _ => return Err("راجع التارجت الشهري.".into()),
    };
    let salary = billing::amount(&request["salary"])?;
    data.terms
        .retain(|row| row.employee != employee || row.effective != day);
    data.terms.push(Terms {
        employee: employee.into(),
        effective: day.into(),
        start,
        minutes,
        target,
        salary,
    });
    Ok(())
}

pub(super) fn review(data: &mut Data, request: &Value, today: &str) -> Response<()> {
    let employee = field(request, "id")?;
    let day = field(request, "day")?;
    let exists = data.people.iter().any(|p| {
        p.id == employee
            && p.periods.iter().any(|period| {
                period.start.as_str() <= day && period.end.as_deref().is_none_or(|end| day <= end)
            })
    });
    if !valid_date(day) || day > today || !exists {
        return Err("اختار يوم شغل صحيح.".into());
    }
    let approved = request["approved"].as_bool().ok_or("راجع حالة الاعتماد.")?;
    let excuse = request["excuse"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    if excuse.is_some_and(|text| text.chars().count() > 120 || text.chars().any(char::is_control)) {
        return Err("اكتب العذر في ١٢٠ حرف أو أقل.".into());
    }
    data.reviews
        .retain(|row| row.employee != employee || row.day != day);
    data.reviews.push(Review {
        employee: employee.into(),
        day: day.into(),
        approved,
        excuse: excuse.map(str::to_owned),
    });
    Ok(())
}

pub(super) fn overtime(shift: &Shift, person: &Person, data: &Data) -> i64 {
    let (Some(out), Ok(arrival)) = (shift.out_epoch, DateTime::parse_from_rfc3339(&shift.in_at))
    else {
        return 0;
    };
    let end = shift.in_epoch
        - i64::from(arrival.hour() * 3600 + arrival.minute() * 60 + arrival.second())
        + (shift.start_min
            + shift
                .scheduled_minutes
                .unwrap_or_else(|| terms(data, person, &shift.day).minutes))
            * 60;
    (out - end).max(0) / 60
}

pub(super) fn add_expense(
    data: &mut Data,
    request: &Value,
    now: DateTime<Local>,
) -> Response<Expense> {
    let amount = billing::amount(&request["amount"])?
        .filter(|n| *n > 0)
        .ok_or("اكتب مبلغ أكبر من صفر.")?;
    let row = Expense {
        id: id(),
        name: name(request)?,
        amount,
        at: now.fixed_offset(),
    };
    data.expenses.push(row.clone());
    Ok(row)
}

pub(super) fn financial<'a>(
    data: &'a Data,
    from: &str,
    to: &str,
) -> (i64, Vec<&'a Expense>, i64, u64) {
    let expenses: Vec<_> = data
        .expenses
        .iter()
        .rev()
        .filter(|row| billing::in_period(row.at, from, to))
        .collect();
    let spent = expenses
        .iter()
        .fold(0_i64, |sum, row| sum.saturating_add(row.amount));
    let mut salaries = 0_i64;
    let mut missing = 0;
    let first = format!("{}-01", &from[..7]);
    for person in &data.people {
        let last = person
            .periods
            .iter()
            .filter_map(|period| {
                let end = period.end.as_deref().unwrap_or(to).min(to);
                (period.start.as_str() <= end && end >= first.as_str()).then_some(end)
            })
            .max();
        if let Some(date) = last {
            if let Some(amount) = terms(data, person, date).salary {
                salaries = salaries.saturating_add(amount);
            } else {
                missing += 1;
            }
        }
    }
    (spent, expenses, salaries, missing)
}

pub(super) fn deletion_summary(data: &Data, request: &Value) -> Response<Value> {
    let key = field(request, "id")?;
    let kind = field(request, "kind")?;
    let bookings: Vec<_> = data
        .bookings
        .iter()
        .filter(|b| match kind {
            "booking" => b.id == key,
            "employee" => b.employee == key,
            _ => false,
        })
        .collect();
    let invoices = data
        .invoices
        .iter()
        .filter(|row| bookings.iter().any(|b| b.id == row.booking))
        .count();
    let shifts = data
        .shifts
        .iter()
        .filter(|row| kind == "employee" && row.employee == key)
        .count();
    let movements = data
        .inventory
        .iter()
        .filter(|row| kind == "item" && row.item == key)
        .count();
    Ok(json!({"bookings":bookings.len(),"invoices":invoices,"shifts":shifts,"movements":movements}))
}

pub(super) fn delete(
    data: &mut Data,
    request: &Value,
    now: DateTime<Local>,
    manager: bool,
) -> Response<()> {
    let key = field(request, "id")?;
    let kind = field(request, "kind")?;
    match kind {
        "booking" | "employee" => {
            if kind == "employee" && !data.people.iter().any(|p| p.id == key && !p.active) {
                return Err("شيل الموظف من القائمة الأول.".into());
            }
            let bookings: Vec<_> = data
                .bookings
                .iter()
                .filter(|b| {
                    if kind == "booking" {
                        b.id == key
                    } else {
                        b.employee == key
                    }
                })
                .map(|b| b.id.clone())
                .collect();
            if kind == "booking" && bookings.is_empty() {
                return Err("الحجز ده مش موجود.".into());
            }
            let invoices: Vec<_> = data
                .invoices
                .iter()
                .filter(|row| bookings.contains(&row.booking))
                .map(|row| row.id.clone())
                .collect();
            if !manager && !invoices.is_empty() {
                return Err("الحجز ده عليه فاتورة. افتح الإدارة عشان تحذفه.".into());
            }
            for invoice in &invoices {
                billing::remove_invoice(data, invoice, now)?;
            }
            data.bookings.retain(|row| !bookings.contains(&row.id));
            if kind == "employee" {
                data.people.retain(|p| p.id != key);
                data.shifts.retain(|row| row.employee != key);
                data.terms.retain(|row| row.employee != key);
                data.reviews.retain(|row| row.employee != key);
                for row in &mut data.inventory {
                    if row.employee.as_deref() == Some(key) {
                        row.employee = None;
                    }
                }
            }
        }
        "item" => {
            let product = inventory::products(data)
                .find(|p| p.id == key)
                .ok_or("الصنف ده مش موجود.")?;
            let name = product.name.to_owned();
            let category = product.category_id.to_owned();
            let moves: BTreeSet<_> = data
                .inventory
                .iter()
                .filter(|row| row.item == key)
                .map(|row| row.id.clone())
                .collect();
            data.categories
                .iter_mut()
                .find(|c| c.id == category)
                .unwrap()
                .items
                .retain(|item| item != &name);
            data.inventory.retain(|row| row.item != key);
            data.valuations.retain(|row| !moves.contains(&row.movement));
            data.prices.retain(|row| row.item != key);
        }
        "category" => {
            let category = data
                .categories
                .iter()
                .find(|c| c.id == key)
                .ok_or("النوع ده مش موجود.")?;
            if !category.items.is_empty() {
                return Err("احذف الأصناف اللي في النوع الأول.".into());
            }
            data.categories.retain(|c| c.id != key);
        }
        "expense" => data.expenses.retain(|row| row.id != key),
        _ => return Err("اختار سجل للحذف.".into()),
    }
    Ok(())
}

pub(super) fn validate(data: &Data) -> bool {
    let employee = |key: &str| data.people.iter().any(|p| p.id == key);
    let mut keys = BTreeSet::new();
    let mut reviews = BTreeSet::new();
    let mut expenses = BTreeSet::new();
    data.terms.iter().all(|row| {
        employee(&row.employee)
            && valid_date(&row.effective)
            && keys.insert((&row.employee, &row.effective))
            && (0..1440).contains(&row.start)
            && (30..=1440).contains(&row.minutes)
            && row.salary.is_none_or(|x| (0..=100_000_000).contains(&x))
            && row.target.is_none_or(|x| x <= 100_000)
    }) && data.reviews.iter().all(|row| {
        employee(&row.employee)
            && valid_date(&row.day)
            && reviews.insert((&row.employee, &row.day))
            && row
                .excuse
                .as_ref()
                .is_none_or(|text| text.chars().count() <= 120)
    }) && data.expenses.iter().all(|row| {
        Uuid::parse_str(&row.id).is_ok()
            && expenses.insert(&row.id)
            && !row.name.trim().is_empty()
            && row.name.chars().count() <= 120
            && (1..=100_000_000).contains(&row.amount)
    })
}
