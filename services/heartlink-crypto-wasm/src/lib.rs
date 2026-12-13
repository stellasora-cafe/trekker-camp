// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

//! The host owns ABI buffers and hash handles. Every pointer must refer to live memory of
//! the specified size, buffers must not overlap, and calls must be synchronous and serial.

use argon2::{Algorithm, Argon2, Params, Version};
use ed25519_dalek::{Signer, SigningKey as EdKey};
use ml_dsa::{EncodedSignature, EncodedVerifyingKey, ExpandedSigningKey, ExpandedSigningKeyBytes};
use ml_dsa::{MlDsa65, Seed as DsaSeed, Signature, SigningKey, VerifyingKey};
use ml_kem::ml_kem_768::{Ciphertext, DecapsulationKey, EncapsulationKey};
use ml_kem::{B32, Decapsulate, Key, KeyExport, Seed};
use sha2::{Digest, Sha384};
use sha3::Sha3_256;
use shake::{Shake256, digest::ExtendableOutput};
use std::alloc::{Layout, alloc_zeroed, dealloc as free};
use std::{mem::MaybeUninit, ptr, slice};
use subtle::ConstantTimeEq;
use x25519_dalek::{PublicKey as XPublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

#[cfg(target_arch = "wasm32")]
mod allocator {
    use super::{MaybeUninit, wipe_bytes};
    use std::alloc::{GlobalAlloc, Layout, System};

    struct WipingAllocator;

    // In addition to explicit wipes, cover dependency allocations, padding, and old allocations
    // after resize (GlobalAlloc's default realloc copies then calls this dealloc).
    unsafe impl GlobalAlloc for WipingAllocator {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            unsafe { System.alloc(layout) }
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            unsafe { System.alloc_zeroed(layout) }
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            unsafe {
                wipe_bytes(ptr.cast::<MaybeUninit<u8>>(), layout.size());
                System.dealloc(ptr, layout);
            }
        }
    }

    #[global_allocator]
    static ALLOCATOR: WipingAllocator = WipingAllocator;
}

const OK: i32 = 1;
const INVALID: i32 = -1;
const KEM_PK: usize = 1184;
const KEM_CT: usize = 1088;
const DSA_PK: usize = 1952;
const DSA_SK: usize = 4032;
const DSA_SIG: usize = 3309;
const XWING_LABEL: &[u8] = b"\\.//^\\";

unsafe fn wipe_bytes(p: *mut MaybeUninit<u8>, len: usize) {
    let bytes = unsafe { slice::from_raw_parts_mut(p, len) };
    let (prefix, words, suffix) = unsafe { bytes.align_to_mut::<MaybeUninit<u64>>() };
    prefix.zeroize();
    words.zeroize();
    suffix.zeroize();
}

#[unsafe(no_mangle)]
pub extern "C" fn heartlink_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    match Layout::array::<u8>(len) {
        Ok(layout) if len != 0 => unsafe { alloc_zeroed(layout) },
        _ => ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn wipe(p: *mut u8, len: usize) {
    if len != 0 {
        unsafe { wipe_bytes(p.cast(), len) };
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(p: *mut u8, len: usize) {
    if let Ok(layout) = Layout::array::<u8>(len)
        && len != 0
        && !p.is_null()
    {
        #[cfg(not(target_arch = "wasm32"))]
        unsafe {
            wipe(p, len)
        };
        unsafe { free(p, layout) };
    }
}

fn expand(seed: &[u8; 32]) -> (DecapsulationKey, StaticSecret) {
    let mut expanded = Zeroizing::new([0u8; 96]);
    // Use the XOF directly to write the expanded key into a wiping buffer.
    Shake256::digest_xof(seed, &mut *expanded);
    let (kem, x) = expanded.split_at(64);
    let kem = DecapsulationKey::from_seed(Seed::try_from(kem).unwrap());
    let x = StaticSecret::from(<[u8; 32]>::try_from(x).unwrap());
    (kem, x)
}

fn combine(pq: &[u8], dh: &[u8; 32], ct_x: &[u8; 32], pk_x: &[u8; 32], out: &mut [u8; 32]) {
    let mut hash = Sha3_256::new();
    for input in [pq, dh, ct_x, pk_x, XWING_LABEL] {
        hash.update(input);
    }
    let mut result = hash.finalize();
    out.copy_from_slice(&result);
    result.as_mut_slice().zeroize();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn xwing_keygen_from_seed(seed: *const [u8; 32], pk: *mut [u8; 1216]) -> i32 {
    let (kem, x) = expand(unsafe { &*seed });
    let (pk_kem, pk_x) = unsafe { &mut *pk }.split_at_mut(KEM_PK);
    pk_kem.copy_from_slice(&kem.encapsulation_key().to_bytes());
    pk_x.copy_from_slice(XPublicKey::from(&x).as_bytes());
    OK
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn xwing_encaps_derand(
    pk: *const [u8; 1216],
    seed: *const [u8; 64],
    ct: *mut [u8; 1120],
    ss: *mut [u8; 32],
) -> i32 {
    let (pk_kem, pk_x) = unsafe { &*pk }.split_at(KEM_PK);
    let Ok(kem) = EncapsulationKey::new(<&Key<EncapsulationKey>>::try_from(pk_kem).unwrap()) else {
        return INVALID;
    };
    let pk_x = XPublicKey::from(<[u8; 32]>::try_from(pk_x).unwrap());
    let (m, x) = unsafe { &*seed }.split_at(32);
    let x = StaticSecret::from(<[u8; 32]>::try_from(x).unwrap());
    let dh = x.diffie_hellman(&pk_x);
    if bool::from(dh.as_bytes().ct_eq(&[0; 32])) {
        return INVALID;
    }

    let (ciphertext, mut pq) = kem.encapsulate_deterministic(<&B32>::try_from(m).unwrap());
    let ct_x = XPublicKey::from(&x);
    let (kem_out, x_out) = unsafe { &mut *ct }.split_at_mut(KEM_CT);
    kem_out.copy_from_slice(&ciphertext);
    x_out.copy_from_slice(ct_x.as_bytes());
    combine(
        &pq,
        dh.as_bytes(),
        ct_x.as_bytes(),
        pk_x.as_bytes(),
        unsafe { &mut *ss },
    );
    pq.as_mut_slice().zeroize();
    OK
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn xwing_decaps(
    seed: *const [u8; 32],
    ct: *const [u8; 1120],
    ss: *mut [u8; 32],
) -> i32 {
    let (kem, x) = expand(unsafe { &*seed });
    let (ct_kem, ct_x) = unsafe { &*ct }.split_at(KEM_CT);
    let ct_x = XPublicKey::from(<[u8; 32]>::try_from(ct_x).unwrap());
    // RFC 7748 scalar multiplication yields zero for the low-order inputs that Noble rejects.
    let dh = x.diffie_hellman(&ct_x);
    let mut pq = kem.decapsulate(<&Ciphertext>::try_from(ct_kem).unwrap());
    combine(
        &pq,
        dh.as_bytes(),
        ct_x.as_bytes(),
        XPublicKey::from(&x).as_bytes(),
        unsafe { &mut *ss },
    );
    pq.as_mut_slice().zeroize();
    OK
}

#[unsafe(no_mangle)]
#[allow(deprecated)] // v1 persists the FIPS 204 expanded encoding.
pub unsafe extern "C" fn mldsa65_keygen(
    seed: *const [u8; 32],
    pk: *mut [u8; DSA_PK],
    sk: *mut [u8; DSA_SK],
) -> i32 {
    let key = SigningKey::<MlDsa65>::from_seed(<&DsaSeed>::from(unsafe { &*seed }));
    let expanded = Zeroizing::new(key.expanded_key().to_expanded());
    unsafe { &mut *pk }.copy_from_slice(&key.as_ref().encode());
    unsafe { &mut *sk }.copy_from_slice(expanded.as_ref());
    OK
}

#[unsafe(no_mangle)]
#[allow(deprecated)] // v1 persists the FIPS 204 expanded encoding.
pub unsafe extern "C" fn mldsa65_sign(
    sk: *const [u8; DSA_SK],
    msg: *const u8,
    sig: *mut [u8; DSA_SIG],
    len: usize,
) -> i32 {
    let sk = unsafe { &*sk };
    // The FIPS decoder assumes each nibble for s1 and s2 is in 0..=8 (eta=4).
    // Accumulate invalid bits across all 11 polynomials before branching.
    let mut invalid = 0;
    for &byte in &sk[128..1536] {
        invalid |= (8u8.wrapping_sub(byte & 15) | 8u8.wrapping_sub(byte >> 4)) >> 7;
    }
    if invalid != 0 {
        return INVALID;
    }
    let key =
        ExpandedSigningKey::<MlDsa65>::from_expanded(<&ExpandedSigningKeyBytes<MlDsa65>>::from(sk));
    let Ok(signature) = key.sign_deterministic(unsafe { slice::from_raw_parts(msg, len) }, &[])
    else {
        return INVALID;
    };
    unsafe { &mut *sig }.copy_from_slice(&signature.encode());
    OK
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mldsa65_verify(
    pk: *const [u8; DSA_PK],
    msg: *const u8,
    sig: *const [u8; DSA_SIG],
    len: usize,
) -> i32 {
    let Some(signature) =
        Signature::<MlDsa65>::decode(<&EncodedSignature<MlDsa65>>::from(unsafe { &*sig }))
    else {
        return 0;
    };
    let key =
        VerifyingKey::<MlDsa65>::decode(<&EncodedVerifyingKey<MlDsa65>>::from(unsafe { &*pk }));
    i32::from(key.verify_with_context(unsafe { slice::from_raw_parts(msg, len) }, &[], &signature))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ed25519_keygen(seed: *const [u8; 32], pk: *mut [u8; 32]) -> i32 {
    let key = EdKey::from_bytes(unsafe { &*seed });
    unsafe { &mut *pk }.copy_from_slice(key.verifying_key().as_bytes());
    OK
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ed25519_sign(
    seed: *const [u8; 32],
    msg: *const u8,
    sig: *mut [u8; 64],
    len: usize,
) -> i32 {
    let key = EdKey::from_bytes(unsafe { &*seed });
    let signature = key.sign(unsafe { slice::from_raw_parts(msg, len) });
    unsafe { &mut *sig }.copy_from_slice(&signature.to_bytes());
    OK
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn argon2id_pin(
    y: *const u8,
    salt: *const u8,
    out: *mut [u8; 64],
    y_len: usize,
    salt_len: usize,
) -> i32 {
    if y_len != 32 || salt_len != 16 {
        return INVALID;
    }
    let params = Params::new(65536, 3, 1, Some(64)).expect("fixed Argon2id parameters");
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let result = argon.hash_password_into(
        unsafe { slice::from_raw_parts(y, y_len) },
        unsafe { slice::from_raw_parts(salt, salt_len) },
        unsafe { &mut *out },
    );
    if result.is_ok() { OK } else { INVALID }
}

#[unsafe(no_mangle)]
pub extern "C" fn sha384_new() -> *mut Sha384 {
    let state = unsafe { alloc_zeroed(Layout::new::<Sha384>()) }.cast::<Sha384>();
    if !state.is_null() {
        unsafe { state.write(Sha384::new()) };
    }
    state
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sha384_update(state: *mut Sha384, input: *const u8, len: usize) {
    unsafe { &mut *state }.update(unsafe { slice::from_raw_parts(input, len) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sha384_finish(state: *mut Sha384, out: *mut [u8; 48]) {
    let result = unsafe { &mut *state }.finalize_reset();
    unsafe { &mut *out }.copy_from_slice(&result);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sha384_destroy(state: *mut Sha384) {
    unsafe { drop(Box::from_raw(state)) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wipe_handles_unaligned_buffers_without_touching_neighbours() {
        let mut buffer = [0x5a; 43];
        unsafe { wipe(buffer.as_mut_ptr().add(1), 41) };
        assert_eq!(buffer[0], 0x5a);
        assert_eq!(buffer[1..42], [0; 41]);
        assert_eq!(buffer[42], 0x5a);
    }

    #[test]
    fn pin_abi_rejects_wrong_input_lengths_before_reading_anything() {
        let mut out = [0x5a; 64];
        assert_eq!(
            unsafe { argon2id_pin(ptr::null(), ptr::null(), &mut out, 31, 16) },
            INVALID
        );
        assert_eq!(
            unsafe { argon2id_pin(ptr::null(), ptr::null(), &mut out, 32, 15) },
            INVALID
        );
        assert_eq!(out, [0x5a; 64]);
    }
}
