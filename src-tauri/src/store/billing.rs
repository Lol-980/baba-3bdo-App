use super::*;
use chrono::{DateTime, FixedOffset};
use std::collections::{BTreeMap, HashMap, VecDeque};

const MAX_PRICE: i64 = 100_000_000;
const MAX_TOTAL: i64 = 9_000_000_000_000_000;
const SERVICES: [&str; 18] = [
    "قص شعر",
    "قص دقن",
    "استشوار",
    "مكوه",
    "استشوار + مكوه",
    "تنضيف بشرة",
    "ماسك",
    "صبغه",
    "بخار وجه",
    "فوطه ساقعه",
    "فوطه سخنه",
    "فوطه قص",
    "فوطه تنشيف",
    "شفره طبية",
    "فرد شعر",
    "حمام كريم",
    "حمام زيت",
    "بروتين",
];

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Service {
    pub(super) id: String,
    name: String,
    price: Option<i64>,
    active: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Price {
    pub(super) item: String,
    pub(super) purchase: Option<i64>,
    pub(super) retail: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Lot {
    source: String,
    quantity: i64,
    unit_cost: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Valuation {
    pub(super) movement: String,
    unit_cost: Option<i64>,
    sale_price: Option<i64>,
    cost: Option<i64>,
    #[serde(default)]
    allocations: Vec<Lot>,
    invoice: Option<String>,
    #[serde(default)]
    buyer: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Line {
    name: String,
    quantity: i64,
    unit_price: i64,
    product: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Invoice {
    pub(super) id: String,
    pub(super) booking: String,
    employee: String,
    customer: String,
    barber: String,
    at: DateTime<FixedOffset>,
    lines: Vec<Line>,
    total: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    paid: Option<i64>,
    #[serde(default)]
    voided: Option<DateTime<FixedOffset>>,
}

pub(super) fn seed(data: &mut Data) {
    if data.services.is_empty() {
        data.services = SERVICES
            .iter()
            .map(|name| Service {
                id: cloud::stable(&format!("service/{name}")),
                name: (*name).into(),
                price: None,
                active: true,
            })
            .collect();
    }
}

pub(super) fn amount(value: &Value) -> Response<Option<i64>> {
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_i64()
        .filter(|price| (0..=MAX_PRICE).contains(price))
        .map(Some)
        .ok_or_else(|| "اكتب سعر صحيح لحد رقمين بعد العلامة العشرية.".into())
}

fn multiply(price: i64, quantity: i64) -> Response<i64> {
    price
        .checked_mul(quantity)
        .filter(|total| total.abs() <= MAX_TOTAL)
        .ok_or_else(|| "قيمة العملية كبيرة جدًا.".into())
}

pub(super) fn service(data: &mut Data, request: &Value) -> Response<()> {
    let desired = name(request)?;
    let key = request["id"].as_str();
    if data
        .services
        .iter()
        .any(|service| service.name == desired && key != Some(service.id.as_str()))
    {
        return Err("اسم الخدمة موجود قبل كده.".into());
    }
    let price = amount(&request["price"])?;
    let active = request["active"].as_bool().unwrap_or(true);
    if let Some(key) = key {
        let row = data
            .services
            .iter_mut()
            .find(|service| service.id == key)
            .ok_or("الخدمة دي مش موجودة.")?;
        row.name = desired;
        row.price = price;
        row.active = active;
    } else {
        data.services.push(Service {
            id: id(),
            name: desired,
            price,
            active: true,
        });
    }
    Ok(())
}

pub(super) fn update_price(data: &mut Data, request: &Value) -> Response<()> {
    let item = field(request, "item")?;
    if !inventory::products(data).any(|p| p.id == item) {
        return Err("الصنف ده مش موجود.".into());
    }
    let price = Price {
        item: item.into(),
        purchase: amount(&request["purchase"])?,
        retail: amount(&request["retail"])?,
    };
    if let Some(existing) = data.prices.iter_mut().find(|p| p.item == item) {
        *existing = price;
    } else {
        data.prices.push(price);
    }
    Ok(())
}

pub(super) fn price(data: &Data, item: &str) -> Option<(Option<i64>, Option<i64>)> {
    data.prices
        .iter()
        .find(|p| p.item == item)
        .map(|p| (p.purchase, p.retail))
}

fn consume(lots: &mut VecDeque<Lot>, mut quantity: i64) -> Vec<Lot> {
    let mut used = Vec::new();
    while quantity > 0 {
        let Some(lot) = lots.front_mut() else {
            used.push(Lot {
                source: String::new(),
                quantity,
                unit_cost: None,
            });
            break;
        };
        let take = lot.quantity.min(quantity);
        used.push(Lot {
            source: lot.source.clone(),
            quantity: take,
            unit_cost: lot.unit_cost,
        });
        lot.quantity -= take;
        quantity -= take;
        if lot.quantity == 0 {
            lots.pop_front();
        }
    }
    used
}

fn lots(data: &Data, item: &str, before: usize) -> VecDeque<Lot> {
    let amounts: HashMap<_, _> = data
        .valuations
        .iter()
        .map(|row| (row.movement.as_str(), row))
        .collect();
    let mut result = VecDeque::new();
    for entry in data.inventory[..before]
        .iter()
        .filter(|movement| movement.item == item)
    {
        let valuation = amounts.get(entry.id.as_str());
        if entry.quantity > 0 {
            if let Some(source) = valuation.filter(|v| !v.allocations.is_empty()) {
                // Returned units are available again at the costs recorded when sold.
                result.extend(source.allocations.iter().cloned());
            } else {
                result.push_back(Lot {
                    source: entry.id.clone(),
                    quantity: entry.quantity,
                    unit_cost: valuation.and_then(|v| v.unit_cost),
                });
            }
        } else if entry.quantity < 0 {
            if let Some(reverses) = &entry.reverses {
                result.retain(|lot| &lot.source != reverses);
            } else {
                consume(&mut result, -entry.quantity);
            }
        }
    }
    result
}

pub(super) fn movement(
    data: &mut Data,
    request: &Value,
    invoice: Option<&str>,
    reversing_invoice: bool,
) -> Response<()> {
    let (index, entry) = data
        .inventory
        .len()
        .checked_sub(1)
        .and_then(|n| data.inventory.get(n).map(|row| (n, row)))
        .ok_or("حركة المخزون مش موجودة.")?;
    let (purchase, retail) = price(data, &entry.item).unwrap_or_default();
    let original = entry
        .reverses
        .as_ref()
        .and_then(|key| data.valuations.iter().find(|row| &row.movement == key));
    if original.is_some_and(|row| row.invoice.is_some()) && !reversing_invoice {
        return Err("الغِ الفاتورة من جرد اليوم عشان يرجع الصنف للمخزون.".into());
    }
    let mut row = Valuation {
        movement: entry.id.clone(),
        unit_cost: None,
        sale_price: None,
        cost: None,
        allocations: Vec::new(),
        invoice: invoice.map(str::to_owned),
        buyer: None,
    };
    if let Some(source) = entry.reverses.as_ref().filter(|_| entry.quantity < 0) {
        let remaining: i64 = lots(data, &entry.item, index)
            .iter()
            .filter(|lot| &lot.source == source)
            .map(|lot| lot.quantity)
            .sum();
        if remaining != -entry.quantity {
            return Err("جزء من الدفعة دي اتصرف. سجّل جرد فعلي بدل التراجع عن الإضافة.".into());
        }
    }
    if let Some(original) = original {
        row.cost = original.cost;
        row.sale_price = original.sale_price;
        row.invoice = original.invoice.clone();
        row.buyer = original.buyer.clone();
        if entry.quantity > 0 {
            row.allocations.clone_from(&original.allocations);
        }
    } else if matches!(
        entry.kind,
        inventory::Kind::Opening | inventory::Kind::Inbound
    ) {
        row.unit_cost = amount(&request["purchase"])?.or(purchase);
    } else if entry.quantity < 0 {
        let mut remaining = lots(data, &entry.item, index);
        row.allocations = consume(&mut remaining, -entry.quantity);
        for lot in &mut row.allocations {
            lot.unit_cost = lot.unit_cost.or(purchase);
        }
        let costs: Option<Vec<_>> = row
            .allocations
            .iter()
            .map(|lot| lot.unit_cost.map(|unit| multiply(unit, lot.quantity)))
            .collect();
        if let Some(costs) = costs {
            row.cost = Some(
                costs
                    .into_iter()
                    .collect::<Response<Vec<_>>>()?
                    .iter()
                    .sum(),
            );
        }
        if entry.kind == inventory::Kind::Sale {
            let unit = amount(&request["sale_price"])?
                .or(retail)
                .ok_or("اكتب سعر البيع للزبون.")?;
            multiply(unit, -entry.quantity)?;
            row.sale_price = Some(unit);
            if let Some(buyer) = request["buyer"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if buyer.chars().count() > 120 || buyer.chars().any(char::is_control) {
                    return Err("اكتب اسم الزبون بشكل صحيح.".into());
                }
                row.buyer = Some(buyer.into());
            }
        }
    }
    if serde_json::to_vec(&row).map_err(failure)?.len() > 12000 {
        return Err("قسّم الكمية على حركتين عشان تفاصيل التكلفة تتحفظ.".into());
    }
    data.valuations.push(row);
    Ok(())
}

pub(super) fn catalog(data: &Data) -> Value {
    json!({"services":data.services.iter().filter(|s|s.active).collect::<Vec<_>>(),
           "products":inventory::catalog(data)["products"]})
}

pub(super) fn active_invoice(data: &Data, booking: &str) -> Option<String> {
    data.invoices
        .iter()
        .find(|bill| bill.booking == booking && bill.voided.is_none())
        .map(|bill| bill.id.clone())
}

pub(super) fn issue(data: &mut Data, request: &Value, now: DateTime<Local>) -> Response<Value> {
    let key = field(request, "booking")?;
    if let Some(existing) = active_invoice(data, key) {
        return Ok(json!(data.invoices.iter().find(|bill| bill.id == existing)));
    }
    let booking = data
        .bookings
        .iter()
        .find(|row| row.id == key)
        .ok_or("الحجز ده مش موجود.")?
        .clone();
    if booking.slot.is_some() && !booking.arrived && booking.done_min.is_none() {
        return Err("سجّل حضور الزبون الأول.".into());
    }
    let person = data
        .people
        .iter()
        .find(|row| row.id == booking.employee)
        .ok_or("الحلّاق مش موجود.")?;
    let mut invoice = Invoice {
        id: id(),
        booking: booking.id.clone(),
        employee: person.id.clone(),
        customer: booking.name.clone(),
        barber: person.name.clone(),
        at: now.fixed_offset(),
        lines: Vec::new(),
        total: 0,
        paid: None,
        voided: None,
    };
    let services = request["services"].as_array().ok_or("اختار الخدمات.")?;
    let products = request["products"].as_array().ok_or("راجع الأصناف.")?;
    if services.len() + products.len() == 0 || services.len() + products.len() > 100 {
        return Err("اختار خدمة أو صنف واحد على الأقل، ولحد 100 بند.".into());
    }
    let mut seen = BTreeSet::new();
    for value in services {
        let key = value.as_str().ok_or("اختار خدمة صحيحة.")?;
        if !seen.insert(key) {
            return Err("الخدمة متكررة.".into());
        }
        let service = data
            .services
            .iter()
            .find(|s| s.id == key && s.active)
            .ok_or("الخدمة مش متاحة.")?;
        let price = service
            .price
            .ok_or("في خدمة سعرها فاضي. حدد السعر من الإدارة.")?;
        invoice.lines.push(Line {
            name: service.name.clone(),
            quantity: 1,
            unit_price: price,
            product: false,
        });
    }
    seen.clear();
    for row in products {
        let item = field(row, "item")?;
        if !seen.insert(item) {
            return Err("الصنف متكرر.".into());
        }
        let quantity = row["quantity"]
            .as_i64()
            .filter(|n| (1..=9999).contains(n))
            .ok_or("اكتب كمية الصنف.")?;
        let product = inventory::products(data)
            .find(|p| p.id == item)
            .ok_or("الصنف ده مش موجود.")?;
        let name = product.name.to_owned();
        let price = amount(&row["sale_price"])?
            .or(product.retail)
            .ok_or("اكتب سعر بيع الصنف.")?;
        let move_request = json!({"item":item,"kind":"sale","quantity":quantity,"employee":booking.employee,"sale_price":price});
        inventory::record_for_invoice(data, &move_request, now)?;
        movement(data, &move_request, Some(&invoice.id), false)?;
        invoice.lines.push(Line {
            name,
            quantity,
            unit_price: price,
            product: true,
        });
    }
    for line in &invoice.lines {
        invoice.total = invoice
            .total
            .checked_add(multiply(line.unit_price, line.quantity)?)
            .filter(|v| *v <= MAX_TOTAL)
            .ok_or("الإجمالي كبير جدًا.")?;
    }
    if let Some(value) = request.get("paid").filter(|value| !value.is_null()) {
        let paid = value
            .as_i64()
            .filter(|n| (0..=invoice.total).contains(n))
            .ok_or("المبلغ اللي اتحاسب عليه الزبون لازم يكون من صفر لحد الإجمالي.")?;
        if !products.is_empty() {
            return Err("سجّل بيع الأصناف من شاشة الحجوزات.".into());
        }
        invoice.paid = Some(paid);
    }
    let booking = data
        .bookings
        .iter_mut()
        .find(|r| r.id == key)
        .ok_or("الحجز ده مش موجود.")?;
    if booking.done_min.is_none() {
        booking.done_min = Some(i64::from(now.hour() * 60 + now.minute()));
        booking.arrived = true;
    }
    if serde_json::to_vec(&invoice).map_err(failure)?.len() > 12000 {
        return Err("بنود الفاتورة كتيرة. قلّل عدد البنود.".into());
    }
    let result = json!(invoice);
    data.invoices.push(invoice);
    Ok(result)
}

pub(super) fn show(data: &Data, request: &Value) -> Response<Value> {
    let key = field(request, "id")?;
    let invoice = data
        .invoices
        .iter()
        .find(|bill| bill.id == key)
        .ok_or("الفاتورة دي مش موجودة.")?;
    Ok(json!(invoice))
}

pub(super) fn void(data: &mut Data, request: &Value, now: DateTime<Local>) -> Response<()> {
    let key = field(request, "id")?;
    let bill = data
        .invoices
        .iter()
        .find(|bill| bill.id == key && bill.voided.is_none())
        .ok_or("الفاتورة ملغية أو مش موجودة.")?;
    if now.fixed_offset() < bill.at {
        return Err("راجع ساعة الجهاز قبل إلغاء الفاتورة.".into());
    }
    let movements: Vec<_> = data
        .valuations
        .iter()
        .filter(|v| v.invoice.as_deref() == Some(key))
        .filter_map(|v| {
            data.inventory
                .iter()
                .find(|m| m.id == v.movement && m.kind == inventory::Kind::Sale)
        })
        .map(|m| (m.id.clone(), m.item.clone()))
        .collect();
    for (original, item) in movements {
        let request = json!({"item":item,"kind":"reverse","original":original});
        inventory::record(data, &request, false, now)?;
        movement(data, &request, Some(key), true)?;
    }
    data.invoices
        .iter_mut()
        .find(|bill| bill.id == key)
        .unwrap()
        .voided = Some(now.fixed_offset());
    Ok(())
}

#[derive(Default, Serialize)]
struct Totals {
    services_revenue: i64,
    product_revenue: i64,
    invoice_revenue: i64,
    standalone_revenue: i64,
    purchases: i64,
    sold_cost: i64,
    consumed_cost: i64,
    products_sold: i64,
    unknown_sales: u32,
    unknown_usage: u32,
    unknown_purchases: u32,
}

impl Totals {
    fn packed(&self) -> Value {
        let mut result = json!(self);
        let revenue = self.services_revenue.saturating_add(self.product_revenue);
        result["revenue"] = json!(revenue);
        result["product_profit"] =
            json!((self.unknown_sales == 0)
                .then(|| self.product_revenue.saturating_sub(self.sold_cost)));
        result["net"] = json!(
            (self.unknown_sales == 0 && self.unknown_usage == 0).then(|| revenue
                .saturating_sub(self.sold_cost)
                .saturating_sub(self.consumed_cost))
        );
        result
    }
}

pub(super) fn in_period(at: DateTime<FixedOffset>, from: &str, to: &str) -> bool {
    let day = at.format("%Y-%m-%d").to_string();
    (from..=to).contains(&day.as_str())
}

pub(super) fn financial(data: &Data, request: &Value) -> Response<Value> {
    let from = field(request, "from")?;
    let to = field(request, "to")?;
    if !valid_date(from) || !valid_date(to) || from > to {
        return Err("اختار فترة صحيحة.".into());
    }
    let mut totals = Totals::default();
    let mut grouped = BTreeMap::<String, (String, u64, i64)>::new();
    let mut bills = Vec::new();
    for invoice in &data.invoices {
        let submitted = in_period(invoice.at, from, to);
        let refunded = invoice.voided.is_some_and(|at| in_period(at, from, to));
        if !submitted && !refunded {
            continue;
        }
        let factor = i64::from(submitted) - i64::from(refunded);
        let gross = invoice.paid.unwrap_or(invoice.total) * factor;
        totals.services_revenue = totals
            .services_revenue
            .saturating_sub((invoice.total - invoice.paid.unwrap_or(invoice.total)) * factor);
        totals.invoice_revenue = totals.invoice_revenue.saturating_add(gross);
        for line in &invoice.lines {
            let amount = multiply(line.unit_price, line.quantity)? * factor;
            if line.product {
                totals.product_revenue = totals.product_revenue.saturating_add(amount);
            } else {
                totals.services_revenue = totals.services_revenue.saturating_add(amount);
            }
        }
        let group = grouped
            .entry(invoice.employee.clone())
            .or_insert_with(|| (invoice.barber.clone(), 0, 0));
        group.1 += u64::from(submitted && !refunded);
        group.2 = group.2.saturating_add(gross);
        bills.push(json!({"invoice":invoice,"issued_in_period":submitted,"cancelled_in_period":refunded,"amount":gross}));
    }
    let original: HashMap<_, _> = data
        .inventory
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect();
    let values: HashMap<_, _> = data
        .valuations
        .iter()
        .map(|row| (row.movement.as_str(), row))
        .collect();
    let mut lines = Vec::new();
    let mut purchases = Vec::new();
    let mut completed = BTreeMap::<&str, usize>::new();
    for book in &data.bookings {
        if book.done_min.is_some() && (from..=to).contains(&book.day.as_str()) {
            *completed.entry(&book.employee).or_default() += 1;
            if !grouped.contains_key(&book.employee) {
                if let Some(person) = data.people.iter().find(|person| person.id == book.employee) {
                    grouped.insert(person.id.clone(), (person.name.clone(), 0, 0));
                }
            }
        }
    }
    let hidden = inventory::cancelled(data);
    for entry in data.inventory.iter().filter(|m| {
        in_period(m.timestamp, from, to)
            && (!hidden.contains(m.id.as_str())
                || invoice_movement(data, m.reverses.as_deref().unwrap_or(&m.id)))
    }) {
        let source = entry
            .reverses
            .as_deref()
            .and_then(|id| original.get(id).copied())
            .unwrap_or(entry);
        let valuation = values.get(source.id.as_str()).copied();
        match source.kind {
            inventory::Kind::Sale | inventory::Kind::Usage => {
                let qty = -entry.quantity;
                let factor = qty.signum();
                let cost = valuation
                    .and_then(|row| row.cost)
                    .map(|value| value * factor);
                if source.kind == inventory::Kind::Usage {
                    match cost {
                        Some(value) => {
                            totals.consumed_cost = totals.consumed_cost.saturating_add(value)
                        }
                        None => totals.unknown_usage += 1,
                    }
                    continue;
                }
                totals.products_sold = totals.products_sold.saturating_add(qty);
                match cost {
                    Some(value) => totals.sold_cost = totals.sold_cost.saturating_add(value),
                    None => totals.unknown_sales += 1,
                }
                let revenue = valuation
                    .and_then(|row| row.sale_price)
                    .map(|price| multiply(price, qty))
                    .transpose()?;
                if valuation.is_none_or(|row| row.invoice.is_none()) {
                    if let Some(value) = revenue {
                        totals.standalone_revenue = totals.standalone_revenue.saturating_add(value);
                        totals.product_revenue = totals.product_revenue.saturating_add(value);
                    } else if cost.is_some() {
                        totals.unknown_sales += 1;
                    }
                }
                let name = inventory::products(data)
                    .find(|product| product.id == entry.item)
                    .map(|product| product.name)
                    .unwrap_or("صنف");
                let employee = source
                    .employee
                    .as_deref()
                    .and_then(|key| data.people.iter().find(|p| p.id == key))
                    .map(|p| p.name.as_str());
                lines.push(
                    json!({"id":entry.id,"name":name,"employee":employee,"at":entry.timestamp,"quantity":qty,"place":"المحل",
                    "unit_sale":valuation.and_then(|row|row.sale_price),
                    "revenue":revenue,"cost":cost,"profit":revenue.zip(cost).map(|(r,c)|r-c),
                    "invoice":valuation.and_then(|row|row.invoice.as_deref()),"buyer":valuation.and_then(|row|row.buyer.as_deref())}),
                );
            }
            inventory::Kind::Inbound | inventory::Kind::Opening => {
                let unit = valuation.and_then(|row| row.unit_cost);
                let cost = unit
                    .map(|price| multiply(price, entry.quantity))
                    .transpose()?;
                if let Some(cost) = cost {
                    totals.purchases = totals.purchases.saturating_add(cost);
                } else {
                    totals.unknown_purchases += 1;
                }
                let name = inventory::products(data)
                    .find(|product| product.id == entry.item)
                    .map(|product| product.name)
                    .unwrap_or("صنف");
                purchases.push(json!({"name":name,"at":entry.timestamp,"quantity":entry.quantity,"unit_cost":unit,"total":cost}));
            }
            _ => {}
        }
    }
    bills.sort_by(|a, b| {
        b["invoice"]["at"]
            .as_str()
            .cmp(&a["invoice"]["at"].as_str())
    });
    lines.reverse();
    purchases.reverse();
    let (spent, expenses, salaries, missing) = operations::financial(data, from, to);
    let mut monthly = totals.packed();
    monthly["expenses"] = json!(spent);
    monthly["salaries"] = json!(salaries);
    monthly["missing_salaries"] = json!(missing);
    monthly["monthly_net"] = json!((missing == 0)
        .then(|| monthly["net"].as_i64())
        .flatten()
        .map(|net| net.saturating_sub(spent).saturating_sub(salaries)));
    Ok(
        json!({"totals":monthly,"bills":bills,"sales":lines,"purchases":purchases,"expenses":expenses,
        "barbers":grouped.into_iter().map(|(id,(name,count,total))|json!({"id":id,"name":name,"count":count,"total":total,
            "completed":completed.get(id.as_str()).copied().unwrap_or(0)})).collect::<Vec<_>>() }),
    )
}

pub(super) fn invoice_movement(data: &Data, id: &str) -> bool {
    data.valuations
        .iter()
        .any(|row| row.movement == id && row.invoice.is_some())
}

pub(super) fn remove_invoice(data: &mut Data, id: &str, now: DateTime<Local>) -> Response<()> {
    if data
        .invoices
        .iter()
        .any(|row| row.id == id && row.voided.is_none())
    {
        void(data, &json!({"id":id}), now)?;
    }
    data.invoices.retain(|row| row.id != id);
    for row in &mut data.valuations {
        if row.invoice.as_deref() == Some(id) {
            row.invoice = None;
        }
    }
    Ok(())
}

pub(super) fn sale_receipt(data: &Data, id: &str) -> Response<Value> {
    let entry = data
        .inventory
        .iter()
        .find(|row| row.id == id && row.kind == inventory::Kind::Sale)
        .filter(|row| !inventory::cancelled(data).contains(row.id.as_str()))
        .ok_or("البيعة دي مش موجودة.")?;
    let valuation = data
        .valuations
        .iter()
        .find(|row| row.movement == id && row.invoice.is_none())
        .ok_or("البيعة دي ملهاش إيصال.")?;
    let price = valuation.sale_price.ok_or("سعر البيع مش متسجّل.")?;
    let product = inventory::products(data)
        .find(|p| p.id == entry.item)
        .ok_or("الصنف ده مش موجود.")?;
    Ok(
        json!({"customer":valuation.buyer,"at":entry.timestamp,"total":multiply(price,-entry.quantity)?,
        "lines":[{"name":product.name,"quantity":-entry.quantity,"unit_price":price}]}),
    )
}

pub(super) fn barber_bookings(data: &Data, key: &str, year: i32, month: u32) -> Vec<Value> {
    let prefix = format!("{year:04}-{month:02}-");
    data.bookings.iter().filter(|b|b.employee==key&&b.day.starts_with(&prefix)).map(|b|
        json!({"id":b.id,"name":b.name,"day":b.day,"slot":b.slot,"done":b.done_min,"invoice":active_invoice(data,&b.id)})).collect()
}

pub(super) fn validate(data: &Data) -> bool {
    let items: BTreeSet<_> = inventory::products(data).map(|p| p.id).collect();
    let movements: BTreeSet<_> = data.inventory.iter().map(|row| row.id.as_str()).collect();
    let invoices: BTreeSet<_> = data.invoices.iter().map(|row| row.id.as_str()).collect();
    let mut seen_prices = BTreeSet::new();
    let mut seen_services = BTreeSet::new();
    let mut seen_valuations = BTreeSet::new();
    let mut active_bookings = BTreeSet::new();
    let valid_amount = |value: Option<i64>| value.is_none_or(|v| (0..=MAX_PRICE).contains(&v));
    data.prices.iter().all(|p| {
        items.contains(&p.item)
            && seen_prices.insert(&p.item)
            && valid_amount(p.purchase)
            && valid_amount(p.retail)
    }) && data.services.iter().all(|s| {
        Uuid::parse_str(&s.id).is_ok()
            && seen_services.insert(&s.id)
            && !s.name.trim().is_empty()
            && s.name.chars().count() <= 120
            && valid_amount(s.price)
    }) && invoices.len() == data.invoices.len()
        && data.invoices.iter().all(|row| {
            let booking = data.bookings.iter().find(|b| b.id == row.booking);
            Uuid::parse_str(&row.id).is_ok()
                && booking.is_some_and(|b| b.employee == row.employee)
                && (row.voided.is_some() || active_bookings.insert(&row.booking))
                && row.voided.is_none_or(|v| v >= row.at)
                && !row.lines.is_empty()
                && row.lines.len() <= 100
                && row.lines.iter().all(|line| {
                    !line.name.trim().is_empty()
                        && (1..=9999).contains(&line.quantity)
                        && valid_amount(Some(line.unit_price))
                })
                && row.lines.iter().try_fold(0_i64, |sum, line| {
                    sum.checked_add(line.unit_price * line.quantity)
                }) == Some(row.total)
                && row.total <= MAX_TOTAL
                && row.paid.is_none_or(|paid| {
                    (0..=row.total).contains(&paid) && row.lines.iter().all(|line| !line.product)
                })
        })
        && data.valuations.iter().all(|row| {
            movements.contains(row.movement.as_str())
                && seen_valuations.insert(&row.movement)
                && valid_amount(row.unit_cost)
                && valid_amount(row.sale_price)
                && row.cost.is_none_or(|c| (0..=MAX_TOTAL).contains(&c))
                && row
                    .invoice
                    .as_deref()
                    .is_none_or(|id| invoices.contains(id))
                && row.allocations.iter().all(|lot| {
                    (1..=1_000_000_000).contains(&lot.quantity) && valid_amount(lot.unit_cost)
                })
        })
}

pub(super) fn barber_totals(
    data: &Data,
    year: i32,
    month: u32,
) -> BTreeMap<String, (usize, usize)> {
    let prefix = format!("{year:04}-{month:02}-");
    let mut totals = BTreeMap::new();
    for booking in data.bookings.iter().filter(|b| b.day.starts_with(&prefix)) {
        let (all, done) = totals.entry(booking.employee.clone()).or_insert((0, 0));
        *all += 1;
        *done += usize::from(booking.done_min.is_some());
    }
    totals
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invoice_and_standalone_sale_are_counted_once_with_historical_costs() {
        let now = Local::now();
        let day = now.format("%Y-%m-%d").to_string();
        let member = id();
        let category = id();
        let booking = id();
        let mut data = Data {
            people: vec![Person {
                id: member.clone(),
                name: "علي".into(),
                barber: true,
                active: true,
                start_min: 600,
                periods: vec![Period {
                    start: day.clone(),
                    end: None,
                }],
            }],
            categories: vec![Category {
                id: category.clone(),
                name: "كريمات".into(),
                items: vec!["كريم".into()],
            }],
            bookings: vec![Booking {
                id: booking.clone(),
                employee: member.clone(),
                name: "زبون".into(),
                phone: "01000000000".into(),
                day: day.clone(),
                slot: None,
                arrived: false,
                done_min: None,
            }],
            ..Data::default()
        };
        seed(&mut data);
        assert_eq!(data.services.len(), 18);
        assert!(data.services.iter().all(|service| service.price.is_none()));
        let haircut = data.services[0].id.clone();
        service(
            &mut data,
            &json!({"id":haircut,"name":"قص شعر","price":10000}),
        )
        .unwrap();
        let item = inventory::product_id(&data.categories[0], "كريم");
        for (index, quantity, purchase) in [(0, 2, 55000), (1, 1, 65000)] {
            let request =
                json!({"item":item,"kind":"inbound","quantity":quantity,"purchase":purchase});
            inventory::record(
                &mut data,
                &request,
                false,
                now + chrono::Duration::seconds(index),
            )
            .unwrap();
            movement(&mut data, &request, None, false).unwrap();
        }
        let direct = json!({"item":item,"kind":"sale","quantity":1,"employee":member,"sale_price":70000,"buyer":"زبون تاني"});
        inventory::record(&mut data, &direct, true, now + chrono::Duration::seconds(2)).unwrap();
        movement(&mut data, &direct, None, false).unwrap();
        let checkout = json!({"booking":booking,"services":[haircut],"products":[{"item":item,"quantity":2,"sale_price":75000}]});
        let bill = issue(&mut data, &checkout, now + chrono::Duration::seconds(3)).unwrap();
        assert_eq!(bill["total"], 160000);
        assert_eq!(
            bill,
            issue(&mut data, &checkout, now + chrono::Duration::seconds(4)).unwrap()
        );
        assert_eq!(data.invoices.len(), 1);
        assert_eq!(inventory::catalog(&data)["products"][0]["balance"], 0);
        assert!(validate(&data));
        let date = json!({"from":day,"to":day});
        let report = financial(&data, &date).unwrap();
        assert_eq!(report["totals"]["revenue"], 230000);
        assert_eq!(report["totals"]["sold_cost"], 175000);
        assert_eq!(report["totals"]["net"], 55000);
        assert_eq!(report["totals"]["purchases"], 175000);
        assert_eq!(report["barbers"][0]["total"], 160000);
        assert_eq!(report["sales"][1]["buyer"], "زبون تاني");
        service(
            &mut data,
            &json!({"id":haircut,"name":"قص شعر","price":15000}),
        )
        .unwrap();
        assert_eq!(
            show(&data, &json!({"id":bill["id"]})).unwrap()["total"],
            160000
        );
        void(
            &mut data,
            &json!({"id":bill["id"]}),
            now + chrono::Duration::seconds(5),
        )
        .unwrap();
        assert_eq!(inventory::catalog(&data)["products"][0]["balance"], 2);
        assert_eq!(financial(&data, &date).unwrap()["totals"]["net"], 15000);
    }
}
