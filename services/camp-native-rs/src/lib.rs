// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

pub mod blurhash;
pub mod crypto;
pub mod exif;
pub mod json;
pub mod mfm;

#[unsafe(no_mangle)]
pub extern "C" fn camp_native_abi_version() -> u32 {
    1
}

/// Computes a SHA-256 digest. Returns 0 on success or -1 for an invalid length or null pointer.
///
/// # Safety
/// For nonzero lengths, input must reference one readable allocation of at least
/// `len` bytes. Output must be writable for 32 bytes. Neither buffer may be
/// concurrently mutated. Input and output may overlap.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn camp_native_sha256(input: *const u8, len: usize, output: *mut u8) -> i32 {
    if output.is_null() || (len != 0 && input.is_null()) || len > isize::MAX as usize {
        return -1;
    }
    let bytes = if len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input, len) }
    };
    let digest = crypto::sha256(bytes);
    unsafe {
        std::ptr::copy_nonoverlapping(digest.as_ptr(), output, 32);
    }
    0
}
#[test]
fn ffi_empty_digest() {
    let mut out = [0; 32];
    assert_eq!(
        unsafe { camp_native_sha256(std::ptr::null(), 0, out.as_mut_ptr()) },
        0
    );
    assert_eq!(out, crypto::sha256(&[]));
}
