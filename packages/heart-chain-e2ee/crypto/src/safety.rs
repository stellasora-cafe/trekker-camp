/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

//! Versioned safety number over Ed25519 identity keys.
//!
//! Both parties pass the identity keys of every device they currently trust.
//! The two sets are ordered so the displayed number does not depend on who
//! asks. This is not a byte copy of Signal's iterative fingerprint; the
//! algorithm id is `heart-chain-safety-v1`. QR rendering is a later UI step.

use sha2::{Digest, Sha256};

const VERSION: &[u8] = b"heart-chain-safety-v1";

pub fn safety_number(mut local: Vec<String>, mut remote: Vec<String>) -> String {
    local.sort();
    remote.sort();
    local.dedup();
    remote.dedup();

    let (first, second) = if local <= remote {
        (local, remote)
    } else {
        (remote, local)
    };
    let mut digits = String::new();
    let mut counter: u32 = 0;
    while digits.len() < 60 {
        let mut hasher = Sha256::new();
        hasher.update(VERSION);
        hasher.update(counter.to_be_bytes());
        for key in &first {
            hasher.update(key.as_bytes());
            hasher.update([0xff]);
        }
        hasher.update([0x00]);
        for key in &second {
            hasher.update(key.as_bytes());
            hasher.update([0xff]);
        }
        // Rejection sampling keeps the decimal digits unbiased.
        for byte in hasher.finalize() {
            if byte < 250 {
                digits.push(char::from(b'0' + (byte % 10)));
                if digits.len() == 60 {
                    break;
                }
            }
        }
        counter = counter.saturating_add(1);
        if counter > 64 {
            break;
        }
    }

    digits
        .as_bytes()
        .chunks(5)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or(""))
        .collect::<Vec<_>>()
        .join(" ")
}
