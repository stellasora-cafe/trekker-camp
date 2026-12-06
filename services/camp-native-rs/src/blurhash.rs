// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

use std::{f64::consts::PI, sync::LazyLock};
const BASE83: &[u8; 83] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
static LINEAR: LazyLock<[f64; 256]> = LazyLock::new(|| {
    std::array::from_fn(|i| {
        let s = i as f64 / 255.;
        if s <= 0.04045 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    })
});
fn srgb(v: f64) -> u32 {
    let v = v.clamp(0., 1.);
    let s = if v <= 0.0031308 {
        12.92 * v
    } else {
        1.055 * v.powf(1. / 2.4) - 0.055
    };
    (255. * s).round() as u32
}
fn validate(rgba: &[u8], width: usize, height: usize) -> Result<(), &'static str> {
    if width == 0
        || height == 0
        || width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(rgba.len())
    {
        Err("invalid RGBA dimensions")
    } else {
        Ok(())
    }
}
fn base83(out: &mut String, value: u32, len: u32) {
    for pos in (0..len).rev() {
        out.push(BASE83[(value / 83u32.pow(pos) % 83) as usize] as char);
    }
}
fn basis(pos: usize, size: usize, count: usize) -> [f64; 9] {
    let mut out = [0.; 9];
    for (i, v) in out[..count].iter_mut().enumerate() {
        *v = (PI * i as f64 * pos as f64 / size as f64).cos();
    }
    out
}
pub fn encode(
    rgba: &[u8],
    width: usize,
    height: usize,
    x_comp: usize,
    y_comp: usize,
) -> Result<String, &'static str> {
    validate(rgba, width, height)?;
    if !(1..=9).contains(&x_comp) || !(1..=9).contains(&y_comp) {
        return Err("invalid component count");
    }
    let xs: Vec<_> = (0..width).map(|x| basis(x, width, x_comp)).collect();
    let mut factors = vec![[0.; 3]; x_comp * y_comp];
    for (y, row) in rgba.chunks_exact(width * 4).enumerate() {
        let mut horizontal = [[0.; 3]; 9];
        for (pixel, weights) in row.chunks_exact(4).zip(&xs) {
            let rgb = [
                LINEAR[pixel[0] as usize],
                LINEAR[pixel[1] as usize],
                LINEAR[pixel[2] as usize],
            ];
            for (sum, &weight) in horizontal[..x_comp].iter_mut().zip(weights) {
                for ch in 0..3 {
                    sum[ch] += rgb[ch] * weight;
                }
            }
        }
        for (fy, &weight) in basis(y, height, y_comp)[..y_comp].iter().enumerate() {
            for fx in 0..x_comp {
                for ch in 0..3 {
                    factors[fy * x_comp + fx][ch] += horizontal[fx][ch] * weight;
                }
            }
        }
    }
    for (i, rgb) in factors.iter_mut().enumerate() {
        let scale = if i == 0 { 1. } else { 2. } / (width * height) as f64;
        for v in rgb {
            *v *= scale;
        }
    }
    let peak = factors[1..]
        .iter()
        .flatten()
        .fold(0f64, |m, &v| m.max(v.abs()));
    let quant = (peak * 166. - 0.5).floor().clamp(0., 82.) as u32;
    let max = (quant + 1) as f64 / 166.;
    let mut out = String::new();
    base83(&mut out, ((y_comp - 1) * 9 + x_comp - 1) as u32, 1);
    base83(&mut out, quant, 1);
    let [r, g, b] = factors[0].map(srgb);
    base83(&mut out, (r << 16) | (g << 8) | b, 4);
    for rgb in &factors[1..] {
        let value = rgb.iter().fold(0, |acc, &v| {
            let s = v / max;
            acc * 19
                + (s.signum() * s.abs().sqrt() * 9. + 9.5)
                    .floor()
                    .clamp(0., 18.) as u32
        });
        base83(&mut out, value, 2);
    }
    Ok(out)
}
pub fn dominant_color_hex(
    rgba: &[u8],
    width: usize,
    height: usize,
) -> Result<String, &'static str> {
    validate(rgba, width, height)?;
    let mut bins = vec![[0u64; 4]; 4096];
    for p in rgba.chunks_exact(4) {
        let index =
            ((p[0] as usize >> 4) << 8) | ((p[1] as usize >> 4) << 4) | (p[2] as usize >> 4);
        let max = *p[..3].iter().max().unwrap() as u64;
        let min = *p[..3].iter().min().unwrap() as u64;
        let weight = (256 + 255 * (max - min) / max.max(1)) * p[3] as u64;
        bins[index][3] += weight;
        for c in 0..3 {
            bins[index][c] += weight * p[c] as u64;
        }
    }
    let &[r, g, b, w] = bins.iter().max_by_key(|bin| bin[3]).unwrap();
    let w = w.max(1);
    Ok(format!("#{:02x}{:02x}{:02x}", r / w, g / w, b / w))
}
#[test]
fn pixels() {
    let rgba: [u8; 64] = std::array::from_fn(|i| (i * 37 + 11) as u8);
    assert_eq!(
        encode(&rgba, 4, 4, 4, 3).unwrap(),
        "LlHoUU^Bvp?Y%hS%J6F^RPM#s}RM"
    );
    assert_eq!(encode(&[255, 0, 0, 0], 1, 1, 1, 1), Ok("00TI:j".into()));
    assert_eq!(encode(&[0; 64], 4, 4, 2, 2), Ok("A00000fQfQfQ".into()));
    assert!(encode(&[], usize::MAX, 2, 1, 1).is_err());
    assert!(encode(&[0; 4], 1, 1, 10, 1).is_err());
    assert_eq!(
        dominant_color_hex(&[255, 0, 0, 255, 128, 128, 128, 255, 0, 255, 0, 0], 3, 1),
        Ok("#ff0000".into())
    );
}
