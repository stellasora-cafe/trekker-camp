// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

use std::collections::BTreeMap;
use std::fmt::Write;

#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<Json>),
    Object(BTreeMap<String, Json>),
}
impl Json {
    pub fn field(&self, key: &str) -> Result<&Json, &'static str> {
        if let Self::Object(fields) = self {
            fields.get(key).ok_or("missing field")
        } else {
            Err("expected object")
        }
    }
    pub fn string(&self) -> Result<&str, &'static str> {
        if let Self::String(s) = self {
            Ok(s)
        } else {
            Err("expected string")
        }
    }
    pub fn size(&self) -> Result<usize, &'static str> {
        if let Self::Number(s) = self {
            s.parse().map_err(|_| "expected unsigned integer")
        } else {
            Err("expected number")
        }
    }
    fn write(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Self::Number(s) => out.push_str(s),
            Self::String(s) => quote(s, out),
            Self::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Self::Object(fields) => {
                out.push('{');
                for (i, (key, item)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    quote(key, out);
                    out.push(':');
                    item.write(out);
                }
                out.push('}');
            }
        }
    }
    pub fn serialize(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
}
fn quote(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => {
                write!(out, "\\u{:04x}", c as u32).unwrap();
            }
            _ => out.push(c),
        }
    }
    out.push('"');
}
struct Parser<'a> {
    rest: &'a str,
}
impl Parser<'_> {
    fn ws(&mut self) {
        self.rest = self.rest.trim_start_matches([' ', '\t', '\n', '\r']);
    }
    fn take(&mut self, p: &str) -> bool {
        if let Some(rest) = self.rest.strip_prefix(p) {
            self.rest = rest;
            true
        } else {
            false
        }
    }
    fn digit_run(&mut self) -> Result<(), &'static str> {
        let n = self.rest.bytes().take_while(u8::is_ascii_digit).count();
        if n == 0 {
            return Err("expected digits");
        }
        self.rest = &self.rest[n..];
        Ok(())
    }
    fn hex(&mut self) -> Result<u32, &'static str> {
        let s = self
            .rest
            .get(..4)
            .filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("invalid Unicode escape")?;
        self.rest = &self.rest[4..];
        Ok(u32::from_str_radix(s, 16).unwrap())
    }
    fn string(&mut self) -> Result<String, &'static str> {
        if !self.take("\"") {
            return Err("expected string");
        }
        let mut out = String::new();
        while let Some(c) = self.rest.chars().next() {
            self.rest = &self.rest[c.len_utf8()..];
            match c {
                '"' => return Ok(out),
                '\\' => {
                    let b = *self.rest.as_bytes().first().ok_or("missing escape")?;
                    if !b.is_ascii() {
                        return Err("invalid escape");
                    }
                    self.rest = &self.rest[1..];
                    out.push(match b {
                        b'"' => '"',
                        b'/' => '/',
                        b'\\' => '\\',
                        b'b' => '\x08',
                        b'f' => '\x0c',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let mut cp = self.hex()?;
                            if (0xd800..=0xdbff).contains(&cp) {
                                if !self.take("\\u") {
                                    return Err("missing low surrogate");
                                }
                                let low = self.hex()?;
                                if !(0xdc00..=0xdfff).contains(&low) {
                                    return Err("invalid low surrogate");
                                }
                                cp = 0x10000 + ((cp - 0xd800) << 10) + low - 0xdc00;
                            }
                            char::from_u32(cp).ok_or("invalid Unicode scalar")?
                        }
                        _ => return Err("invalid escape"),
                    });
                }
                c if c < ' ' => return Err("unescaped control character"),
                _ => out.push(c),
            }
        }
        Err("unterminated string")
    }
    fn value(&mut self, depth: usize) -> Result<Json, &'static str> {
        self.ws();
        if depth > 64 {
            return Err("nesting limit");
        }
        if self.take("null") {
            return Ok(Json::Null);
        }
        if self.take("true") {
            return Ok(Json::Bool(true));
        }
        if self.take("false") {
            return Ok(Json::Bool(false));
        }
        if self.rest.starts_with('"') {
            return self.string().map(Json::String);
        }
        if self.take("[") {
            let mut items = Vec::new();
            self.ws();
            if !self.take("]") {
                loop {
                    items.push(self.value(depth + 1)?);
                    self.ws();
                    if self.take("]") {
                        break;
                    }
                    if !self.take(",") {
                        return Err("expected comma");
                    }
                }
            }
            return Ok(Json::Array(items));
        }
        if self.take("{") {
            let mut fields = BTreeMap::new();
            self.ws();
            if !self.take("}") {
                loop {
                    self.ws();
                    let key = self.string()?;
                    self.ws();
                    if !self.take(":") {
                        return Err("expected colon");
                    }
                    fields.insert(key, self.value(depth + 1)?);
                    self.ws();
                    if self.take("}") {
                        break;
                    }
                    if !self.take(",") {
                        return Err("expected comma");
                    }
                }
            }
            return Ok(Json::Object(fields));
        }
        let start = self.rest;
        self.take("-");
        if !self.take("0") {
            self.digit_run()?;
        }
        if self.take(".") {
            self.digit_run()?;
        }
        if self.take("e") || self.take("E") {
            if !self.take("-") {
                self.take("+");
            }
            self.digit_run()?;
        }
        Ok(Json::Number(start[..start.len() - self.rest.len()].into()))
    }
}
pub fn parse(s: &str) -> Result<Json, &'static str> {
    let mut p = Parser { rest: s };
    let value = p.value(0)?;
    p.ws();
    if !p.rest.is_empty() {
        return Err("trailing JSON");
    }
    Ok(value)
}
#[test]
fn round_trip() {
    let v = parse(r#"{"s":"\ud83d\ude00\n\"","values":[true,null,-12.5e+4]}"#).unwrap();
    assert_eq!(v.field("s").unwrap().string(), Ok("😀\n\""));
    assert_eq!(parse(&v.serialize()), Ok(v));
    for bad in ["01", "[1,]", "1.", "1e", "true!", "\"\\ud800\""] {
        assert!(parse(bad).is_err());
    }
}
