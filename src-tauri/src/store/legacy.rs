use super::*;
use chrono::{NaiveTime, TimeZone};
use std::collections::BTreeMap;

fn get(input: &Value, key: &str, empty: Value) -> Response<Value> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(empty),
        Some(Value::String(raw)) => serde_json::from_str(raw).map_err(failure),
        Some(value) => Ok(value.clone()),
    }
}

fn time(day: &str, minute: i64) -> Response<chrono::DateTime<Local>> {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").map_err(failure)?;
    let minute = u32::try_from(minute).map_err(failure)?;
    let clock = NaiveTime::from_num_seconds_from_midnight_opt(
        minute.checked_mul(60).ok_or("وقت غير صحيح.")?,
        0,
    )
    .ok_or("وقت غير صحيح.")?;
    Local
        .from_local_datetime(&date.and_time(clock))
        .earliest()
        .ok_or_else(|| "وقت الحضور مش موجود في التوقيت المحلي.".into())
}

pub(super) fn import(data: &mut Data, input: &Value) -> Response<usize> {
    let keys = [
        "baba3bdo-emp-v2",
        "baba3bdo-v2",
        "baba3bdo-att-v2",
        "baba3bdo-cat-v2",
    ];
    if !input.is_object() || !keys.iter().any(|key| input.get(key).is_some()) {
        return Err("اختار ملف JSON فيه بيانات بابا عبده القديمة.".into());
    }
    let before = count(data);
    let people = get(input, keys[0], json!([]))?;
    let bookings = get(input, keys[1], json!([]))?;
    let shifts = get(input, keys[2], json!({}))?;
    let categories = get(input, keys[3], json!([]))?;
    let invalid = "البيانات القديمة فيها سجل ناقص أو غير صحيح.";
    for row in people.as_array().ok_or(invalid)? {
        let name = field(row, "n")?.trim();
        if data.people.iter().any(|p| p.name == name) {
            continue;
        }
        let active = row["on"].as_bool().ok_or(invalid)?;
        let start = field(row, "from")?.to_owned();
        let end = if active {
            None
        } else {
            Some(field(row, "off")?.to_owned())
        };
        data.people.push(Person {
            id: cloud::stable(&format!("legacy/employee/{name}")),
            name: name.into(),
            barber: row["bar"].as_bool().ok_or(invalid)?,
            active,
            start_min: row["st"].as_i64().ok_or(invalid)?,
            periods: vec![Period { start, end }],
        });
    }
    let mut occurrences = BTreeMap::new();
    for row in bookings.as_array().ok_or(invalid)? {
        let index = occurrences.entry(row.to_string()).or_insert(0);
        let id = cloud::stable(&format!("legacy/booking/{row}/{index}"));
        *index += 1;
        if data.bookings.iter().any(|b| b.id == id) {
            continue;
        }
        let barber = field(row, "b")?;
        let employee = data
            .people
            .iter()
            .find(|p| p.barber && p.name == barber)
            .ok_or("في حجز من غير حلّاق معروف في الملف.")?;
        let slot = match field(row, "t")? {
            "q" => None,
            "a" => Some(row["h"].as_i64().ok_or(invalid)?),
            _ => return Err(invalid.into()),
        };
        data.bookings.push(Booking {
            id,
            employee: employee.id.clone(),
            name: field(row, "n")?.into(),
            phone: field(row, "p")?.into(),
            day: field(row, "d")?.into(),
            slot,
            arrived: row["in"].as_bool().ok_or(invalid)?,
            done_min: row["dn"].as_i64(),
        });
    }
    for (day, rows) in shifts.as_object().ok_or(invalid)? {
        for (name, row) in rows.as_object().ok_or(invalid)? {
            let person = data
                .people
                .iter()
                .find(|p| p.name == *name)
                .ok_or("في سجل حضور من غير موظف معروف.")?;
            if data
                .shifts
                .iter()
                .any(|s| s.employee == person.id && s.day == *day)
            {
                continue;
            }
            let check_in = row["i"].as_i64().ok_or(invalid)?;
            let input = time(day, check_in)?;
            let output = if let Some(check_out) = row["o"].as_i64() {
                let out_date = if check_out < check_in {
                    NaiveDate::parse_from_str(day, "%Y-%m-%d")
                        .map_err(failure)?
                        .succ_opt()
                        .ok_or(invalid)?
                        .to_string()
                } else {
                    day.clone()
                };
                Some(time(&out_date, check_out)?)
            } else {
                None
            };
            data.shifts.push(Shift {
                employee: person.id.clone(),
                day: day.clone(),
                in_at: input.to_rfc3339(),
                in_epoch: input.timestamp(),
                out_at: output.as_ref().map(|t| t.to_rfc3339()),
                out_epoch: output.as_ref().map(|t| t.timestamp()),
                start_min: person.start_min,
                archived: true,
                scheduled_minutes: None,
            });
        }
    }
    for row in categories.as_array().ok_or(invalid)? {
        let name = field(row, "n")?.trim();
        let category = match data
            .categories
            .iter()
            .position(|category| category.name == name)
        {
            Some(index) => &mut data.categories[index],
            None => {
                data.categories.push(Category {
                    id: cloud::stable(&format!("legacy/category/{name}")),
                    name: name.into(),
                    items: Vec::new(),
                });
                data.categories.last_mut().ok_or(invalid)?
            }
        };
        for item in row["items"].as_array().ok_or(invalid)? {
            let item = item.as_str().ok_or(invalid)?.to_owned();
            if !category.items.contains(&item) {
                category.items.push(item);
            }
        }
    }
    validate_backup(&Backup {
        version: 1,
        saved_at: Utc::now().to_rfc3339(),
        data: data.clone(),
    })?;
    Ok(count(data) - before)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_old_storage_without_duplicates_or_pin() {
        let old = json!({
            "baba3bdo-emp-v2":[{"n":"حلّاق","st":600,"bar":true,"on":true,"from":"2026-10-01"}],
            "baba3bdo-v2":[{"n":"زبون","b":"حلّاق","t":"q","p":"01000000000","d":"2026-10-03","in":false,"dn":null}],
            "baba3bdo-att-v2":{"2026-10-03":{"حلّاق":{"i":1400,"o":60}}},
            "baba3bdo-cat-v2":[{"n":"معدات","items":["مكنة"]}],
            "baba3bdo-pin-v2":"1234",
        });
        let mut data = Data::default();
        assert_eq!(import(&mut data, &old).unwrap(), 5);
        assert_eq!(import(&mut data, &old).unwrap(), 0);
        assert_eq!(data.bookings[0].employee, data.people[0].id);
        assert_eq!(
            data.shifts[0].out_epoch.unwrap() - data.shifts[0].in_epoch,
            6000
        );
    }
}
