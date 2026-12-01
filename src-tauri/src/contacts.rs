pub(super) fn normalize_phone(phone: &str) -> String {
    let mut compact = String::with_capacity(phone.len());
    for character in phone.chars() {
        match character {
            '٠'..='٩' => compact.push((b'0' + (character as u32 - '٠' as u32) as u8) as char),
            '۰'..='۹' => compact.push((b'0' + (character as u32 - '۰' as u32) as u8) as char),
            '-' | '‐'..='–' | '.' | '(' | ')' | '\u{061c}' | '\u{200e}' | '\u{200f}' => {}
            character if character.is_whitespace() => {}
            character => compact.push(character),
        }
    }

    if let Some(national) = compact
        .strip_prefix("+20")
        .or_else(|| compact.strip_prefix("0020"))
    {
        if national.len() == 10
            && national.starts_with('1')
            && national.bytes().all(|byte| byte.is_ascii_digit())
        {
            return format!("0{national}");
        }
        if national.len() == 11
            && national.starts_with("01")
            && national.bytes().all(|byte| byte.is_ascii_digit())
        {
            return national.to_owned();
        }
    }
    compact
}

#[cfg(test)]
mod tests {
    use super::normalize_phone;

    #[test]
    fn normalizes_egyptian_mobile_contacts() {
        for number in [
            "01012345678",
            "+20 (101) 234-5678",
            "+20 (0) 101 234 5678",
            "0020 101 234 5678",
            "٠١٠ ١٢٣٤–٥٦٧٨",
            "+۲۰ ۱۰۱ ۲۳۴۵۶۷۸",
        ] {
            assert_eq!(normalize_phone(number), "01012345678");
        }
    }

    #[test]
    fn leaves_unsupported_numbers_for_booking_validation() {
        assert_eq!(normalize_phone("+44 1234 567890"), "+441234567890");
        assert_eq!(normalize_phone("+20 2 1234 5678"), "+20212345678");
        assert_eq!(normalize_phone("01012345678 ext 12"), "01012345678ext12");
    }
}
