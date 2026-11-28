//! CQL result values rendered as text.

use dbu_core::Result;

/// A bounds-checked reader over a frame body.
pub struct Reader<'a>(pub &'a [u8]);

impl<'a> Reader<'a> {
    pub fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if n > self.0.len() {
            return Err("malformed reply from the server".into());
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }
    pub fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_be_bytes(self.take(2)?.try_into().unwrap()))
    }
    pub fn i32(&mut self) -> Result<i32> {
        Ok(i32::from_be_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn string(&mut self) -> Result<String> {
        let n = self.u16()? as usize;
        Ok(String::from_utf8_lossy(self.take(n)?).into_owned())
    }
    /// A length-prefixed value; a negative length is null.
    pub fn bytes(&mut self) -> Result<Option<&'a [u8]>> {
        let n = self.i32()?;
        if n < 0 {
            return Ok(None);
        }
        self.take(n as usize).map(Some)
    }
}

pub enum Type {
    Simple(u16),
    List(Box<Type>),
    Map(Box<Type>, Box<Type>),
    Udt(Vec<(String, Type)>),
    Tuple(Vec<Type>),
}

pub fn parse_type(r: &mut Reader, depth: usize) -> Result<Type> {
    if depth > 16 {
        return Err("a type is nested too deeply".into());
    }
    Ok(match r.u16()? {
        0x00 => {
            r.string()?;
            Type::Simple(0x00)
        }
        0x20 | 0x22 => Type::List(Box::new(parse_type(r, depth + 1)?)),
        0x21 => Type::Map(Box::new(parse_type(r, depth + 1)?), Box::new(parse_type(r, depth + 1)?)),
        0x30 => {
            r.string()?;
            r.string()?;
            let n = r.u16()?;
            Type::Udt((0..n).map(|_| Ok((r.string()?, parse_type(r, depth + 1)?))).collect::<Result<_>>()?)
        }
        0x31 => {
            let n = r.u16()?;
            Type::Tuple((0..n).map(|_| parse_type(r, depth + 1)).collect::<Result<_>>()?)
        }
        id => Type::Simple(id),
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn signed(bytes: &[u8]) -> Option<i128> {
    if bytes.is_empty() || bytes.len() > 16 {
        return None;
    }
    let start = if bytes[0] & 0x80 != 0 { -1i128 } else { 0 };
    Some(bytes.iter().fold(start, |n, &b| n << 8 | i128::from(b)))
}

/// Year, month and day for a count of days since 1970-01-01.
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day)
}

fn date(days: i64) -> String {
    let (y, m, d) = civil(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn timestamp(millis: i64) -> String {
    let (days, ms) = (millis.div_euclid(86_400_000), millis.rem_euclid(86_400_000));
    format!("{}T{:02}:{:02}:{:02}.{:03}Z", date(days), ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
}

fn decimal(bytes: &[u8]) -> Option<String> {
    let scale = i32::from_be_bytes(bytes.get(..4)?.try_into().ok()?);
    let unscaled = signed(&bytes[4..])?;
    let digits = unscaled.unsigned_abs().to_string();
    let sign = if unscaled < 0 { "-" } else { "" };
    Some(match scale {
        0 => format!("{sign}{digits}"),
        s if s > 0 && s < 100 => {
            let s = s as usize;
            let padded = format!("{digits:0>width$}", width = s + 1);
            let (whole, fraction) = padded.split_at(padded.len() - s);
            format!("{sign}{whole}.{fraction}")
        }
        s => format!("{sign}{digits}E{}", -s),
    })
}

fn simple(id: u16, b: &[u8]) -> Option<String> {
    let int = || signed(b).map(|n| n.to_string());
    Some(match id {
        0x01 | 0x0d => String::from_utf8_lossy(b).into_owned(),
        0x02 | 0x05 | 0x09 | 0x0e | 0x13 | 0x14 => int()?,
        0x04 => (*b.first()? != 0).to_string(),
        0x06 => decimal(b)?,
        0x07 => f64::from_be_bytes(b.try_into().ok()?).to_string(),
        0x08 => f32::from_be_bytes(b.try_into().ok()?).to_string(),
        0x0b => timestamp(i64::from_be_bytes(b.try_into().ok()?)),
        0x0c | 0x0f if b.len() == 16 => {
            let h = hex(b);
            format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
        }
        0x10 => match b.len() {
            4 => std::net::Ipv4Addr::from(<[u8; 4]>::try_from(b).ok()?).to_string(),
            16 => std::net::Ipv6Addr::from(<[u8; 16]>::try_from(b).ok()?).to_string(),
            _ => return None,
        },
        // Dates are unsigned, with the epoch in the middle of the range.
        0x11 => date(i64::from(u32::from_be_bytes(b.try_into().ok()?)) - (1 << 31)),
        0x12 => {
            let n = i64::from_be_bytes(b.try_into().ok()?);
            let s = n / 1_000_000_000;
            format!("{:02}:{:02}:{:02}.{:09}", s / 3600, s / 60 % 60, s % 60, n % 1_000_000_000)
        }
        _ => return None,
    })
}

pub fn render(kind: &Type, bytes: &[u8]) -> Result<String> {
    let mut r = Reader(bytes);
    let item = |r: &mut Reader, t: &Type| -> Result<String> {
        Ok(match r.bytes()? {
            Some(b) => render(t, b)?,
            None => "null".into(),
        })
    };
    Ok(match kind {
        Type::Simple(id) => simple(*id, bytes).unwrap_or_else(|| format!("0x{}", hex(bytes))),
        Type::List(t) => {
            let n = r.i32()?;
            let items = (0..n).map(|_| item(&mut r, t)).collect::<Result<Vec<_>>>()?;
            format!("[{}]", items.join(", "))
        }
        Type::Map(k, v) => {
            let n = r.i32()?;
            let items = (0..n)
                .map(|_| Ok(format!("{}: {}", item(&mut r, k)?, item(&mut r, v)?)))
                .collect::<Result<Vec<_>>>()?;
            format!("{{{}}}", items.join(", "))
        }
        Type::Udt(fields) => {
            let mut items = Vec::new();
            for (name, t) in fields {
                // Fields added to the type later are simply absent from old values.
                if r.0.is_empty() {
                    break;
                }
                items.push(format!("{name}: {}", item(&mut r, t)?));
            }
            format!("{{{}}}", items.join(", "))
        }
        Type::Tuple(types) => {
            let items = types.iter().map(|t| item(&mut r, t)).collect::<Result<Vec<_>>>()?;
            format!("({})", items.join(", "))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_values() {
        assert_eq!(simple(0x09, &(-5i32).to_be_bytes()).unwrap(), "-5");
        assert_eq!(simple(0x0b, &1_700_000_000_123i64.to_be_bytes()).unwrap(), "2023-11-14T22:13:20.123Z");
        assert_eq!(simple(0x11, &((1u32 << 31) + 19_358).to_be_bytes()).unwrap(), "2023-01-01");
        assert_eq!(decimal(&[0, 0, 0, 3, 0xff]).unwrap(), "-0.001");
    }
}
