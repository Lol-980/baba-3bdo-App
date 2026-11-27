use super::*;

fn parse_pin(value: &Value) -> Response<&str> {
    value
        .as_str()
        .filter(|pin| pin.len() == 4 && pin.bytes().all(|b| b.is_ascii_digit()) && *pin != "0000")
        .ok_or_else(|| "اكتب 4 أرقام غير 0000.".into())
}

fn hash(value: &str) -> Response<String> {
    let salt = SaltString::generate(&mut OsRng);
    Ok(Argon2::default()
        .hash_password(value.as_bytes(), &salt)
        .map_err(failure)?
        .to_string())
}

fn matches(hash: &str, value: &str) -> Response<bool> {
    Ok(Argon2::default()
        .verify_password(value.as_bytes(), &PasswordHash::new(hash).map_err(failure)?)
        .is_ok())
}

impl Store {
    fn check_pin(&mut self, key: &str, value: &str) -> Response<()> {
        if self.retry_at.is_some_and(|until| until > Instant::now()) {
            return Err("استنى شوية وحاول تاني.".into());
        }
        let stored = self
            .get(key)?
            .ok_or("لسه مفيش رقم احتياطي متسجّل على الجهاز.")?;
        if !matches(&stored, value)? {
            self.attempts += 1;
            if self.attempts >= 5 {
                self.retry_at = Some(Instant::now() + Duration::from_secs(60));
                self.attempts = 0;
            }
            return Err("الرقم اللي دخلته مش صحيح.".into());
        }
        self.attempts = 0;
        self.retry_at = None;
        Ok(())
    }

    pub(super) fn pin_update(&mut self, request: &Value) -> Response<Value> {
        let current = field(request, "current")?;
        let new = if request["pin"].is_null() {
            None
        } else {
            Some(parse_pin(&request["pin"])?)
        };
        let recovery = if request["recovery"].is_null() {
            None
        } else {
            Some(parse_pin(&request["recovery"])?)
        };
        if new.is_none() && recovery.is_none() {
            return Err("اكتب رقم جديد أو رقم احتياطي.".into());
        }
        self.check_pin("pin", current)?;
        if let Some(recovery) = recovery {
            if recovery == new.unwrap_or(current) {
                return Err("اختار رقم احتياطي مختلف عن رقم الدخول.".into());
            }
        } else if let Some(new) = new {
            if let Some(existing) = self.get("recovery_pin")? {
                if matches(&existing, new)? {
                    return Err("اختار رقم دخول مختلف عن الرقم الاحتياطي.".into());
                }
            }
        }
        let entries = [
            ("pin", new.map(hash).transpose()?),
            ("recovery_pin", recovery.map(hash).transpose()?),
        ];
        let tx = self.db.transaction().map_err(failure)?;
        for (key, value) in entries {
            if let Some(value) = value {
                tx.execute("INSERT INTO app_state VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload",params![key,value]).map_err(failure)?;
            }
        }
        tx.commit().map_err(failure)?;
        Ok(Value::Null)
    }

    pub(super) fn pin_reset(&mut self, request: &Value) -> Response<Value> {
        let new = parse_pin(&request["pin"])?;
        let recovery = field(request, "recovery")?;
        if recovery == new {
            return Err("اختار رقم دخول مختلف عن الرقم الاحتياطي.".into());
        }
        self.check_pin("recovery_pin", recovery)?;
        self.put("pin", &hash(new)?)?;
        self.token = None;
        self.preview = None;
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_changes_pin_without_a_default_override() {
        let mut store = Store::open(Path::new(":memory:")).unwrap();
        let session = store
            .dispatch(json!({"action":"unlock","pin":"1234"}), None)
            .unwrap();
        assert!(store
            .dispatch(
                json!({"action":"pin_reset","recovery":"0000","pin":"5678"}),
                None
            )
            .is_err());
        store
            .dispatch(
                json!({"action":"pin_update","current":"1234","recovery":"8241"}),
                session["token"].as_str(),
            )
            .unwrap();
        assert!(store
            .dispatch(
                json!({"action":"pin_reset","recovery":"0000","pin":"5678"}),
                None
            )
            .is_err());
        store
            .dispatch(
                json!({"action":"pin_reset","recovery":"8241","pin":"5678"}),
                None,
            )
            .unwrap();
        assert!(store
            .dispatch(json!({"action":"unlock","pin":"1234"}), None)
            .is_err());
        assert!(store
            .dispatch(json!({"action":"unlock","pin":"5678"}), None)
            .is_ok());
    }
}
