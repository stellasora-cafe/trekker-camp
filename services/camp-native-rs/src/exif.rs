// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

pub fn strip_jpeg_metadata(data: &[u8]) -> Result<Vec<u8>, &'static str> {
    if !data.starts_with(&[255, 216]) {
        return Err("missing JPEG SOI");
    }
    let mut out = Vec::with_capacity(data.len());
    out.extend_from_slice(&data[..2]);
    let mut i = 2;
    while i < data.len() {
        let start = i;
        if data[i] != 255 {
            return Err("expected JPEG marker");
        }
        while data.get(i) == Some(&255) {
            i += 1;
        }
        let marker = *data.get(i).ok_or("truncated JPEG marker")?;
        i += 1;
        match marker {
            0xd9 => {
                out.extend_from_slice(&data[start..i]);
                return Ok(out);
            }
            0x01 => {
                out.extend_from_slice(&data[start..i]);
                continue;
            }
            0 | 0xd0..=0xd8 => return Err("unexpected JPEG marker"),
            _ => {}
        }
        let length = data.get(i..i + 2).ok_or("missing JPEG length")?;
        let len = u16::from_be_bytes(length.try_into().unwrap()) as usize;
        if len < 2 || len > data.len() - i {
            return Err("invalid JPEG length");
        }
        i += len;
        if !matches!(marker, 0xe1..=0xef | 0xfe) {
            out.extend_from_slice(&data[start..i]);
        }
        if marker == 0xda {
            let scan = i;
            loop {
                let next = data[i..]
                    .iter()
                    .position(|&b| b == 255)
                    .ok_or("unterminated JPEG scan")?
                    + i;
                i = next + 1;
                while data.get(i) == Some(&255) {
                    i += 1;
                }
                match data.get(i) {
                    Some(0 | 0xd0..=0xd7) => i += 1,
                    Some(_) => {
                        out.extend_from_slice(&data[scan..next]);
                        i = next;
                        break;
                    }
                    None => return Err("truncated JPEG scan"),
                }
            }
        }
    }
    Err("missing JPEG EOI")
}
const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut i = 0;
    while i < 256 {
        let mut v = i as u32;
        let mut bit = 0;
        while bit < 8 {
            v = (v >> 1) ^ if v & 1 != 0 { 0xedb88320 } else { 0 };
            bit += 1;
        }
        table[i] = v;
        i += 1;
    }
    table
};
fn crc32(data: &[u8]) -> u32 {
    !data.iter().fold(u32::MAX, |crc, &b| {
        CRC_TABLE[((crc as u8) ^ b) as usize] ^ (crc >> 8)
    })
}
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
pub fn strip_png_metadata(data: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut chunks = data.strip_prefix(PNG).ok_or("invalid PNG signature")?;
    let mut out = PNG.to_vec();
    let mut first = true;
    while chunks.len() >= 12 {
        let len = u32::from_be_bytes(chunks[..4].try_into().unwrap()) as usize;
        if len > chunks.len() - 12 {
            return Err("truncated PNG chunk");
        }
        let (chunk, rest) = chunks.split_at(len + 12);
        chunks = rest;
        let kind = &chunk[4..8];
        if crc32(&chunk[4..8 + len]).to_be_bytes() != chunk[8 + len..] {
            return Err("invalid PNG CRC");
        }
        if first != (kind == b"IHDR") || (first && len != 13) {
            return Err("invalid PNG header");
        }
        first = false;
        if !matches!(kind, b"eXIf" | b"tEXt" | b"zTXt" | b"iTXt" | b"tIME") {
            out.extend_from_slice(chunk);
        }
        if kind == b"IEND" {
            return if len == 0 && rest.is_empty() {
                Ok(out)
            } else {
                Err("invalid PNG end")
            };
        }
    }
    Err("missing PNG end")
}
#[test]
fn jpeg_scans() {
    let scan = [255, 218, 0, 2, 33, 255, 0, 255, 208, 12];
    let soi = [255, 216];
    let jfif = [255, 224, 0, 4, 0, 0];
    let end = [255, 217];
    let meta = [255, 225, 0, 4, 12, 34];
    let jpeg = [&soi[..], &meta, &jfif, &scan, &meta, &scan, &end].concat();
    assert_eq!(
        strip_jpeg_metadata(&jpeg).unwrap(),
        [&soi[..], &jfif, &scan, &scan, &end].concat()
    );
    assert!(strip_jpeg_metadata(&jpeg[..jpeg.len() - 2]).is_err());
}
#[test]
fn png_chunks() {
    fn chunk(kind: &[u8], bytes: &[u8]) -> Vec<u8> {
        let body = [kind, bytes].concat();
        [
            &(bytes.len() as u32).to_be_bytes()[..],
            &body,
            &crc32(&body).to_be_bytes(),
        ]
        .concat()
    }
    assert_eq!(crc32(b"123456789"), 0xcbf43926);
    let header = chunk(b"IHDR", &[0; 13]);
    let text = chunk(b"eXIf", b"GPS");
    let animation = chunk(b"fcTL", &[42; 26]);
    let end = chunk(b"IEND", &[]);
    let mut image = [PNG, &header, &text, &animation, &end].concat();
    assert_eq!(
        strip_png_metadata(&image).unwrap(),
        [PNG, &header, &animation, &end].concat()
    );
    image[PNG.len() + header.len() + 8] ^= 1;
    assert!(strip_png_metadata(&image).is_err());
}
