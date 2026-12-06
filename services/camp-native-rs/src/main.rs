// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

use camp_native_rs::{
    blurhash, crypto, exif,
    json::{self, Json},
    mfm,
};
use std::{
    hint::black_box,
    io::{self, BufRead, Write},
    time::{Duration, Instant},
};
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
fn base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for group in data.chunks(3) {
        let bits = u32::from_be_bytes([
            0,
            group[0],
            *group.get(1).unwrap_or(&0),
            *group.get(2).unwrap_or(&0),
        ]);
        for i in 0..4 {
            out.push(if i > group.len() {
                '='
            } else {
                ALPHABET[((bits >> (18 - 6 * i)) & 63) as usize] as char
            });
        }
    }
    out
}
fn decode(s: &str) -> Result<Vec<u8>, &'static str> {
    if s.len() % 4 != 0 {
        return Err("invalid base64 length");
    }
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    for (index, g) in s.as_bytes().chunks_exact(4).enumerate() {
        let mut bits = 0u32;
        let mut pad = 0;
        for (i, &b) in g.iter().enumerate() {
            bits <<= 6;
            if b == b'=' && i >= 2 && index + 1 == s.len() / 4 {
                pad += 1;
                continue;
            }
            if pad > 0 {
                return Err("invalid base64 padding");
            }
            bits |= match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => 26 + b - b'a',
                b'0'..=b'9' => 52 + b - b'0',
                b'+' => 62,
                b'/' => 63,
                _ => return Err("invalid base64 byte"),
            } as u32;
        }
        if (pad == 1 && bits & 255 != 0) || (pad == 2 && bits & 65535 != 0) {
            return Err("invalid base64 pad bits");
        }
        out.extend_from_slice(&bits.to_be_bytes()[1..4 - pad]);
    }
    Ok(out)
}
fn object<const N: usize>(fields: [(&str, Json); N]) -> Json {
    Json::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn run(req: &Json) -> Result<Json, &'static str> {
    let string = |k| req.field(k)?.string();
    let size = |k| req.field(k)?.size();
    let result = match string("op")? {
        "ping" => "pong".into(),
        "html_to_plain_text" => mfm::html_to_plain_text(string("html")?),
        "extract_mfm" => {
            let e = mfm::extract_mfm_entities(string("text")?);
            let list = |v: Vec<String>| Json::Array(v.into_iter().map(Json::String).collect());
            return Ok(object([
                ("mentions", list(e.mentions)),
                ("hashtags", list(e.hashtags)),
                ("emojis", list(e.emojis)),
                ("urls", list(e.urls)),
            ]));
        }
        op @ ("blurhash" | "dominant_color") => {
            let rgba = decode(string("rgbaBase64")?)?;
            let w = size("width")?;
            let h = size("height")?;
            if op == "blurhash" {
                blurhash::encode(&rgba, w, h, size("xComp")?, size("yComp")?)?
            } else {
                blurhash::dominant_color_hex(&rgba, w, h)?
            }
        }
        "strip_exif" => {
            let data = decode(string("dataBase64")?)?;
            let clean = match string("format")? {
                "jpeg" => exif::strip_jpeg_metadata(&data),
                "png" => exif::strip_png_metadata(&data),
                _ => return Err("unknown image format"),
            }?;
            base64(&clean)
        }
        "hmac_sha256" => crypto::hex_encode(&crypto::hmac_sha256(
            string("key")?.as_bytes(),
            string("data")?.as_bytes(),
        )),
        _ => return Err("unknown operation"),
    };
    Ok(Json::String(result))
}
fn response(line: &str) -> String {
    let req = json::parse(line);
    let id = req
        .as_ref()
        .ok()
        .and_then(|v| v.field("id").ok())
        .cloned()
        .unwrap_or(Json::Null);
    let (key, value, ok) = match req.and_then(|v| run(&v)) {
        Ok(v) => ("result", v, true),
        Err(e) => ("error", Json::String(e.into()), false),
    };
    object([("id", id), ("ok", Json::Bool(ok)), (key, value)]).serialize()
}
fn bench<T>(label: &str, mut f: impl FnMut() -> T) {
    let start = Instant::now();
    let mut iterations = 0;
    while start.elapsed() < Duration::from_millis(250) {
        black_box(f());
        iterations += 1;
    }
    println!(
        "{label}: {:.0} ops/sec",
        iterations as f64 / start.elapsed().as_secs_f64()
    );
}
fn main() -> io::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--bench") {
        let rgba = [91; 32 * 32 * 4];
        bench("blurhash 32x32", || {
            blurhash::encode(black_box(&rgba), 32, 32, 4, 3).unwrap()
        });
        bench("dominant_color 32x32", || {
            blurhash::dominant_color_hex(black_box(&rgba), 32, 32).unwrap()
        });
        bench("html_to_plain_text", || {
            mfm::html_to_plain_text(black_box("<p>Hello &amp; goodbye</p>"))
        });
        bench("extract_mfm", || {
            mfm::extract_mfm_entities(black_box("@user #camp :wave: https://camp.example"))
        });
        bench("hmac_sha256 4 KiB", || {
            crypto::hmac_sha256(b"key", black_box(&rgba))
        });
        return Ok(());
    }
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut buf = Vec::new();
    loop {
        buf.clear();
        if input.read_until(b'\n', &mut buf)? == 0 {
            break;
        }
        let line = std::str::from_utf8(&buf).unwrap_or("");
        writeln!(output, "{}", response(line))?;
        output.flush()?;
    }
    Ok(())
}
#[test]
fn protocol() {
    for data in [&b""[..], b"A", b"AB", b"ABC", &[0, 255, 128, 19]] {
        assert_eq!(decode(&base64(data)).unwrap(), data);
    }
    for bad in ["AA=A", "YQ==AAAA", "=AAA", "A", "Af=="] {
        assert!(decode(bad).is_err());
    }
    assert_eq!(
        response(r#"{"id":1,"op":"ping"}"#),
        r#"{"id":1,"ok":true,"result":"pong"}"#
    );
    assert!(response("nonsense").contains("\"ok\":false"));
}
