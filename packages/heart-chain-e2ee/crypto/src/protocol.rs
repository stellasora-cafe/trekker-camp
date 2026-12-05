/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

//! PQXDH-style initial agreement, then vodozemac's Double Ratchet.
//!
//! The ratchet is not implemented here. `Session::from_root_key_material` and
//! `Session::from_root_key_material_inbound` are vodozemac's supported way to
//! replace only the Olm 3DH handshake (a hybrid KEM is the case the API names).
//! The shared-secret layout follows libsignal's PQXDH: 32 discontinuity bytes,
//! then X25519 agreements, then the ML-KEM-1024 shared secret. HKDF-SHA256 uses
//! libsignal's label and the first 64 bytes become the root key and chain key
//! vodozemac consumes verbatim. A failed X25519 or ML-KEM step aborts; there is
//! no classical-only or ML-KEM-only fallback.

use std::fmt;

use ml_kem::kem::{Decapsulate, Encapsulate, Generate, KeyExport};
use ml_kem::MlKem1024;
use ml_kem::{DecapsulationKey, EncapsulationKey, Key};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use vodozemac::olm::{
    Account, AccountPickle, OlmMessage, Session, SessionConfig, SessionKeys, SessionPickle,
};
use vodozemac::{
    base64_decode, base64_encode, Curve25519PublicKey, Curve25519SecretKey, Ed25519PublicKey,
    Ed25519Signature,
};
use zeroize::Zeroize;

use crate::rng::SysRng;
use crate::safety;

const STATE_VERSION: u8 = 1;
const PAYLOAD_VERSION: u8 = 1;
const ENVELOPE_VERSION: u8 = 1;
const MAX_TEXT_CHARS: usize = 2000;
const MAX_DEVICES: usize = 16;
const MAX_STORED_PREKEYS: usize = 200;
const KDF_LABEL: &[u8] = b"WhisperText_X25519_SHA-256_CRYSTALS-KYBER-1024";

#[derive(Debug)]
pub struct CryptoError {
    pub code: &'static str,
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code)
    }
}

impl std::error::Error for CryptoError {}

fn err(code: &'static str) -> CryptoError {
    CryptoError { code }
}

fn b64(bytes: &[u8]) -> String {
    base64_encode(bytes)
}

fn unb64(value: &str) -> Result<Vec<u8>, CryptoError> {
    base64_decode(value).map_err(|_| err("invalid-encoding"))
}

fn unb64_exact<const N: usize>(value: &str) -> Result<[u8; N], CryptoError> {
    let bytes = unb64(value)?;
    let array: [u8; N] = bytes.try_into().map_err(|_| err("invalid-encoding"))?;
    Ok(array)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OneTimeSecret {
    id: u32,
    secret_b64: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OneTimePublic {
    id: u32,
    public_key: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    user_id: String,
    device_id: u32,
    identity_ed25519: String,
    session_pickle: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustedIdentity {
    user_id: String,
    device_id: u32,
    identity_ed25519: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalState {
    v: u8,
    registration_id: u32,
    pickle_key_b64: String,
    account_pickle: String,
    signed_pre_key_id: u32,
    signed_pre_key_secret_b64: String,
    kyber_pre_key_id: u32,
    kyber_seed_b64: String,
    next_one_time_id: u32,
    one_time_pre_keys: Vec<OneTimeSecret>,
    sessions: Vec<StoredSession>,
    trusted: Vec<TrustedIdentity>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadBundle {
    registration_id: u32,
    identity_ed25519: String,
    identity_x25519: String,
    identity_x25519_sig: String,
    signed_pre_key_id: u32,
    signed_pre_key: String,
    signed_pre_key_sig: String,
    kyber_pre_key_id: u32,
    kyber_public: String,
    kyber_sig: String,
    one_time_pre_keys: Vec<OneTimePublic>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerBundle {
    user_id: String,
    device_id: u32,
    identity_ed25519: String,
    identity_x25519: String,
    identity_x25519_sig: String,
    signed_pre_key_id: u32,
    signed_pre_key: String,
    signed_pre_key_sig: String,
    kyber_pre_key_id: u32,
    kyber_public: String,
    kyber_sig: String,
    one_time_pre_key: Option<OneTimePublic>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handshake {
    ephemeral_key: String,
    kem_ciphertext: String,
    signed_pre_key_id: u32,
    one_time_pre_key_id: u32,
    kyber_pre_key_id: u32,
    identity_ed25519: String,
    identity_x25519: String,
    identity_x25519_sig: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeCopy {
    user_id: String,
    device_id: u32,
    #[serde(rename = "type")]
    kind: String,
    olm_type: usize,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    handshake: Option<Handshake>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    v: u8,
    alg: Value,
    sender: EnvelopeSender,
    copies: Vec<EnvelopeCopy>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeSender {
    user_id: String,
    device_id: u32,
    identity_ed25519: String,
}

fn alg_object() -> Value {
    json!({
        "agreement": "PQXDH",
        "kem": "X25519+ML-KEM-1024",
        "kdf": "HKDF-SHA256",
        "kdfLabel": "WhisperText_X25519_SHA-256_CRYSTALS-KYBER-1024",
        "ratchet": "vodozemac-double-ratchet",
        "aead": "Olm-AES-256-CBC-HMAC-SHA256",
        "impl": "vodozemac",
        "implVersion": "0.12.0",
    })
}

fn parse_state(json: &str) -> Result<LocalState, CryptoError> {
    let state: LocalState = serde_json::from_str(json).map_err(|_| err("invalid-state"))?;
    if state.v != STATE_VERSION {
        return Err(err("invalid-state"));
    }
    Ok(state)
}

fn pickle_key(state: &LocalState) -> Result<[u8; 32], CryptoError> {
    unb64_exact(&state.pickle_key_b64)
}

fn open_account(state: &LocalState) -> Result<Account, CryptoError> {
    let key = pickle_key(state)?;
    let pickle = AccountPickle::from_encrypted(&state.account_pickle, &key)
        .map_err(|_| err("invalid-state"))?;
    Ok(Account::from_pickle(pickle))
}

fn store_account(state: &mut LocalState, account: &Account) -> Result<(), CryptoError> {
    let key = pickle_key(state)?;
    state.account_pickle = account.pickle().encrypt(&key);
    Ok(())
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("operating system random number generator");
    bytes
}

fn sign(account: &Account, message: &[u8]) -> String {
    b64(&account.sign(message).to_bytes())
}

fn verify(identity_b64: &str, message: &[u8], signature_b64: &str) -> Result<(), CryptoError> {
    let identity_bytes = unb64_exact::<32>(identity_b64)?;
    let identity =
        Ed25519PublicKey::from_slice(&identity_bytes).map_err(|_| err("bad-signature"))?;
    let signature =
        Ed25519Signature::from_slice(&unb64(signature_b64)?).map_err(|_| err("bad-signature"))?;
    identity
        .verify(message, &signature)
        .map_err(|_| err("bad-signature"))
}

fn x25519_public(secret: &Curve25519SecretKey) -> Curve25519PublicKey {
    Curve25519PublicKey::from(secret)
}

fn dh(secret: &Curve25519SecretKey, public: &Curve25519PublicKey) -> Result<[u8; 32], CryptoError> {
    let shared = secret
        .diffie_hellman(public)
        .ok_or(err("non-contributory"))?;
    Ok(*shared.as_bytes())
}

fn kyber_keys_from_seed(
    seed: &[u8],
) -> Result<(DecapsulationKey<MlKem1024>, EncapsulationKey<MlKem1024>), CryptoError> {
    let seed_array = ml_kem::Seed::try_from(seed).map_err(|_| err("invalid-state"))?;
    let dk = DecapsulationKey::<MlKem1024>::from_seed(seed_array);
    let ek = dk.encapsulation_key().clone();
    Ok((dk, ek))
}

fn generate_kyber() -> (Vec<u8>, Vec<u8>) {
    let mut rng = SysRng;
    let dk = DecapsulationKey::<MlKem1024>::try_generate_from_rng(&mut rng)
        .expect("kyber key generation");
    let seed = dk.to_bytes();
    let ek = dk.encapsulation_key().to_bytes();
    (seed.as_slice().to_vec(), ek.as_slice().to_vec())
}

fn ek_from_bytes(bytes: &[u8]) -> Result<EncapsulationKey<MlKem1024>, CryptoError> {
    let key =
        Key::<EncapsulationKey<MlKem1024>>::try_from(bytes).map_err(|_| err("invalid-bundle"))?;
    EncapsulationKey::<MlKem1024>::new(&key).map_err(|_| err("invalid-bundle"))
}

fn public_one_time(secret: &OneTimeSecret) -> Result<OneTimePublic, CryptoError> {
    let raw = unb64_exact::<32>(&secret.secret_b64)?;
    let public = x25519_public(&Curve25519SecretKey::from_slice(&raw));
    Ok(OneTimePublic {
        id: secret.id,
        public_key: b64(public.as_bytes()),
    })
}

fn bundle_from_state(state: &LocalState) -> Result<UploadBundle, CryptoError> {
    let account = open_account(state)?;
    let keys = account.identity_keys();
    let signed_secret =
        Curve25519SecretKey::from_slice(&unb64_exact::<32>(&state.signed_pre_key_secret_b64)?);
    let signed_public = x25519_public(&signed_secret);
    let (_, ek) = kyber_keys_from_seed(&unb64(&state.kyber_seed_b64)?)?;
    let ek_bytes = ek.to_bytes();
    let mut one_time_pre_keys = Vec::with_capacity(state.one_time_pre_keys.len());
    for secret in &state.one_time_pre_keys {
        one_time_pre_keys.push(public_one_time(secret)?);
    }
    Ok(UploadBundle {
        registration_id: state.registration_id,
        identity_ed25519: b64(keys.ed25519.as_bytes()),
        identity_x25519: b64(keys.curve25519.as_bytes()),
        identity_x25519_sig: sign(&account, keys.curve25519.as_bytes()),
        signed_pre_key_id: state.signed_pre_key_id,
        signed_pre_key: b64(signed_public.as_bytes()),
        signed_pre_key_sig: sign(&account, signed_public.as_bytes()),
        kyber_pre_key_id: state.kyber_pre_key_id,
        kyber_public: b64(ek_bytes.as_slice()),
        kyber_sig: sign(&account, ek_bytes.as_slice()),
        one_time_pre_keys,
    })
}

fn fresh_one_time(id: u32) -> OneTimeSecret {
    let secret = Curve25519SecretKey::new();
    let mut bytes = secret.to_bytes();
    let encoded = OneTimeSecret {
        id,
        secret_b64: b64(bytes.as_ref()),
    };
    bytes.zeroize();
    encoded
}

pub fn generate_device(one_time_count: u32) -> Result<String, CryptoError> {
    let count = one_time_count.clamp(1, 100);
    let account = Account::new();
    let pickle_key = random_bytes::<32>();
    let signed_secret = Curve25519SecretKey::new();
    let mut signed_bytes = signed_secret.to_bytes();
    let (kyber_seed, _) = generate_kyber();
    let mut one_time_pre_keys = Vec::with_capacity(count as usize);
    for id in 1..=count {
        one_time_pre_keys.push(fresh_one_time(id));
    }
    let mut registration = u32::from_le_bytes(random_bytes::<4>()) & 0x3fff;
    if registration == 0 {
        registration = 1;
    }
    let mut state = LocalState {
        v: STATE_VERSION,
        registration_id: registration,
        pickle_key_b64: b64(&pickle_key),
        account_pickle: String::new(),
        signed_pre_key_id: 1,
        signed_pre_key_secret_b64: b64(signed_bytes.as_ref()),
        kyber_pre_key_id: 1,
        kyber_seed_b64: b64(&kyber_seed),
        next_one_time_id: count + 1,
        one_time_pre_keys,
        sessions: Vec::new(),
        trusted: Vec::new(),
    };
    signed_bytes.zeroize();
    store_account(&mut state, &account)?;
    let bundle = bundle_from_state(&state)?;
    Ok(
        serde_json::to_string(&json!({ "state": state, "bundle": bundle }))
            .map_err(|_| err("invalid-state"))?,
    )
}

pub fn replenish(state_json: &str, count: u32) -> Result<String, CryptoError> {
    let mut state = parse_state(state_json)?;
    let count = count.clamp(1, 100) as usize;
    if state.one_time_pre_keys.len() + count > MAX_STORED_PREKEYS {
        return Err(err("too-many-prekeys"));
    }
    let mut created = Vec::with_capacity(count);
    for _ in 0..count {
        let id = state.next_one_time_id;
        state.next_one_time_id = state.next_one_time_id.saturating_add(1);
        let secret = fresh_one_time(id);
        created.push(public_one_time(&secret)?);
        state.one_time_pre_keys.push(secret);
    }
    Ok(
        serde_json::to_string(&json!({ "state": state, "oneTimePreKeys": created }))
            .map_err(|_| err("invalid-state"))?,
    )
}

pub fn has_session(
    state_json: &str,
    user_id: &str,
    device_id: u32,
    identity_ed25519: &str,
) -> Result<bool, CryptoError> {
    let state = parse_state(state_json)?;
    Ok(state.sessions.iter().any(|session| {
        session.user_id == user_id
            && session.device_id == device_id
            && session.identity_ed25519 == identity_ed25519
    }))
}

pub fn public_bundle(state_json: &str) -> Result<String, CryptoError> {
    let state = parse_state(state_json)?;
    let bundle = bundle_from_state(&state)?;
    serde_json::to_string(&bundle).map_err(|_| err("invalid-state"))
}

pub fn local_identity(state_json: &str) -> Result<String, CryptoError> {
    let state = parse_state(state_json)?;
    let account = open_account(&state)?;
    Ok(b64(account.identity_keys().ed25519.as_bytes()))
}

fn check_identity(
    state: &mut LocalState,
    user_id: &str,
    device_id: u32,
    identity: &str,
    accept_change: bool,
) -> Result<(), CryptoError> {
    if let Some(existing) = state
        .trusted
        .iter()
        .find(|item| item.user_id == user_id && item.device_id == device_id)
    {
        if existing.identity_ed25519 != identity {
            if !accept_change {
                return Err(err("identity-changed"));
            }
            state
                .sessions
                .retain(|session| !(session.user_id == user_id && session.device_id == device_id));
            let slot = state
                .trusted
                .iter_mut()
                .find(|item| item.user_id == user_id && item.device_id == device_id)
                .unwrap();
            slot.identity_ed25519 = identity.to_owned();
        }
    } else {
        state.trusted.push(TrustedIdentity {
            user_id: user_id.to_owned(),
            device_id,
            identity_ed25519: identity.to_owned(),
        });
    }
    Ok(())
}

fn derive_root_chain(secret_input: &[u8]) -> ([u8; 32], [u8; 32]) {
    use hkdf::Hkdf;
    let hkdf = Hkdf::<Sha256>::new(None, secret_input);
    let mut okm = [0u8; 64];
    hkdf.expand(KDF_LABEL, &mut okm)
        .expect("HKDF expand of 64 bytes");
    let mut root = [0u8; 32];
    let mut chain = [0u8; 32];
    root.copy_from_slice(&okm[..32]);
    chain.copy_from_slice(&okm[32..]);
    okm.zeroize();
    (root, chain)
}

struct AgreementPublic {
    ephemeral: Curve25519PublicKey,
    kem_ciphertext: Vec<u8>,
    root: [u8; 32],
    chain: [u8; 32],
}

fn agree_as_alice(
    account: &Account,
    peer: &PeerBundle,
    one_time: &Curve25519PublicKey,
) -> Result<(AgreementPublic, Curve25519SecretKey), CryptoError> {
    let peer_x25519 = Curve25519PublicKey::from_slice(&unb64(&peer.identity_x25519)?)
        .map_err(|_| err("invalid-bundle"))?;
    verify(
        &peer.identity_ed25519,
        peer_x25519.as_bytes(),
        &peer.identity_x25519_sig,
    )?;
    let signed_prekey = Curve25519PublicKey::from_slice(&unb64(&peer.signed_pre_key)?)
        .map_err(|_| err("invalid-bundle"))?;
    verify(
        &peer.identity_ed25519,
        signed_prekey.as_bytes(),
        &peer.signed_pre_key_sig,
    )?;
    let kyber_public = unb64(&peer.kyber_public)?;
    verify(&peer.identity_ed25519, &kyber_public, &peer.kyber_sig)?;
    let ek = ek_from_bytes(&kyber_public)?;

    let ephemeral = Curve25519SecretKey::new();
    let mut secrets = Vec::with_capacity(32 * 6);
    secrets.extend_from_slice(&[0xff; 32]);
    secrets.extend_from_slice(&dh(account.curve25519_secret_key(), &signed_prekey)?);
    secrets.extend_from_slice(&dh(&ephemeral, &peer_x25519)?);
    secrets.extend_from_slice(&dh(&ephemeral, &signed_prekey)?);
    secrets.extend_from_slice(&dh(&ephemeral, one_time)?);
    let (ciphertext, shared) = ek.encapsulate_with_rng(&mut SysRng);
    secrets.extend_from_slice(shared.as_slice());
    let (root, chain) = derive_root_chain(&secrets);
    secrets.zeroize();
    let ratchet = Curve25519SecretKey::new();
    Ok((
        AgreementPublic {
            ephemeral: x25519_public(&ephemeral),
            kem_ciphertext: ciphertext.as_slice().to_vec(),
            root,
            chain,
        },
        ratchet,
    ))
}

fn agree_as_bob(
    state: &LocalState,
    account: &Account,
    handshake: &Handshake,
) -> Result<([u8; 32], [u8; 32], Curve25519PublicKey), CryptoError> {
    if handshake.signed_pre_key_id != state.signed_pre_key_id
        || handshake.kyber_pre_key_id != state.kyber_pre_key_id
        || handshake.one_time_pre_key_id == 0
    {
        return Err(err("unknown-prekey"));
    }
    verify(
        &handshake.identity_ed25519,
        &unb64(&handshake.identity_x25519)?,
        &handshake.identity_x25519_sig,
    )?;
    let alice_x25519 = Curve25519PublicKey::from_slice(&unb64(&handshake.identity_x25519)?)
        .map_err(|_| err("invalid-envelope"))?;
    let ephemeral = Curve25519PublicKey::from_slice(&unb64(&handshake.ephemeral_key)?)
        .map_err(|_| err("invalid-envelope"))?;
    let mut signed_secret_bytes = unb64_exact(&state.signed_pre_key_secret_b64)?;
    let signed_secret = Curve25519SecretKey::from_slice(&signed_secret_bytes);
    signed_secret_bytes.zeroize();
    let one_time = state
        .one_time_pre_keys
        .iter()
        .find(|item| item.id == handshake.one_time_pre_key_id)
        .ok_or(err("unknown-prekey"))?;
    let mut one_time_secret_bytes = unb64_exact(&one_time.secret_b64)?;
    let one_time_secret = Curve25519SecretKey::from_slice(&one_time_secret_bytes);
    one_time_secret_bytes.zeroize();
    let (dk, _) = kyber_keys_from_seed(&unb64(&state.kyber_seed_b64)?)?;
    let kem_ct = unb64(&handshake.kem_ciphertext)?;
    let shared = dk
        .decapsulate_slice(&kem_ct)
        .map_err(|_| err("decrypt-failed"))?;

    let mut secrets = Vec::with_capacity(32 * 6);
    secrets.extend_from_slice(&[0xff; 32]);
    secrets.extend_from_slice(&dh(&signed_secret, &alice_x25519)?);
    secrets.extend_from_slice(&dh(account.curve25519_secret_key(), &ephemeral)?);
    secrets.extend_from_slice(&dh(&signed_secret, &ephemeral)?);
    secrets.extend_from_slice(&dh(&one_time_secret, &ephemeral)?);
    secrets.extend_from_slice(shared.as_slice());
    let (root, chain) = derive_root_chain(&secrets);
    secrets.zeroize();
    Ok((root, chain, ephemeral))
}

fn session_keys(
    alice_identity: &Curve25519PublicKey,
    ephemeral: &Curve25519PublicKey,
    one_time: &Curve25519PublicKey,
) -> SessionKeys {
    SessionKeys {
        identity_key: *alice_identity,
        base_key: *ephemeral,
        one_time_key: *one_time,
    }
}

fn olm_parts(message: &OlmMessage) -> (usize, String) {
    let (olm_type, bytes) = message.to_parts();
    (olm_type, b64(&bytes))
}

fn olm_from_parts(olm_type: usize, body: &str) -> Result<OlmMessage, CryptoError> {
    let bytes = unb64(body)?;
    OlmMessage::from_parts(olm_type, &bytes).map_err(|_| err("decrypt-failed"))
}

fn ratchet_public(message: &OlmMessage) -> Curve25519PublicKey {
    match message {
        OlmMessage::Normal(message) => message.ratchet_key(),
        OlmMessage::PreKey(message) => message.message().ratchet_key(),
    }
}

fn payload(text: &str) -> Result<Vec<u8>, CryptoError> {
    if text.is_empty() {
        return Err(err("empty-plaintext"));
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(err("plaintext-too-long"));
    }
    let encoded =
        serde_json::to_vec(&json!({ "v": PAYLOAD_VERSION, "type": "text", "text": text }))
            .map_err(|_| err("invalid-state"))?;
    Ok(encoded)
}

fn open_payload(bytes: &[u8]) -> Result<String, CryptoError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| err("decrypt-failed"))?;
    if value.get("v").and_then(Value::as_u64) != Some(u64::from(PAYLOAD_VERSION))
        || value.get("type").and_then(Value::as_str) != Some("text")
    {
        return Err(err("decrypt-failed"));
    }
    value
        .get("text")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or(err("decrypt-failed"))
}

fn save_session(
    state: &mut LocalState,
    user_id: &str,
    device_id: u32,
    identity: &str,
    session: &Session,
) -> Result<(), CryptoError> {
    let key = pickle_key(state)?;
    let pickle = session.pickle().encrypt(&key);
    if let Some(existing) = state.sessions.iter_mut().find(|item| {
        item.user_id == user_id && item.device_id == device_id && item.identity_ed25519 == identity
    }) {
        existing.session_pickle = pickle;
    } else {
        state.sessions.push(StoredSession {
            user_id: user_id.to_owned(),
            device_id,
            identity_ed25519: identity.to_owned(),
            session_pickle: pickle,
        });
    }
    Ok(())
}

fn load_session(
    state: &LocalState,
    user_id: &str,
    device_id: u32,
    identity: &str,
) -> Result<Option<Session>, CryptoError> {
    let Some(stored) = state.sessions.iter().find(|item| {
        item.user_id == user_id && item.device_id == device_id && item.identity_ed25519 == identity
    }) else {
        return Ok(None);
    };
    let key = pickle_key(state)?;
    let pickle = SessionPickle::from_encrypted(&stored.session_pickle, &key)
        .map_err(|_| err("invalid-state"))?;
    Ok(Some(Session::from_pickle(pickle)))
}

fn validate_id(value: &str) -> Result<(), CryptoError> {
    if value.is_empty() || value.len() > 128 || value.chars().any(|ch| ch.is_control()) {
        return Err(err("invalid-address"));
    }
    Ok(())
}

fn validate_device(device_id: u32) -> Result<(), CryptoError> {
    if (1..=127).contains(&device_id) {
        Ok(())
    } else {
        Err(err("invalid-address"))
    }
}

pub fn encrypt(
    state_json: &str,
    sender_user_id: &str,
    sender_device_id: u32,
    bundles_json: &str,
    plaintext: &str,
    accept_identity_change: bool,
) -> Result<String, CryptoError> {
    validate_id(sender_user_id)?;
    validate_device(sender_device_id)?;
    let clear = payload(plaintext)?;
    let mut state = parse_state(state_json)?;
    let account = open_account(&state)?;
    let bundles: Vec<PeerBundle> =
        serde_json::from_str(bundles_json).map_err(|_| err("invalid-bundle"))?;
    if bundles.is_empty() || bundles.len() > MAX_DEVICES {
        return Err(err("invalid-bundle"));
    }
    let mut copies = Vec::with_capacity(bundles.len());
    for peer in &bundles {
        validate_id(&peer.user_id)?;
        validate_device(peer.device_id)?;
        check_identity(
            &mut state,
            &peer.user_id,
            peer.device_id,
            &peer.identity_ed25519,
            accept_identity_change,
        )?;
        if let Some(mut session) = load_session(
            &state,
            &peer.user_id,
            peer.device_id,
            &peer.identity_ed25519,
        )? {
            let message = session.encrypt(&clear).map_err(|_| err("encrypt-failed"))?;
            let (olm_type, body) = olm_parts(&message);
            save_session(
                &mut state,
                &peer.user_id,
                peer.device_id,
                &peer.identity_ed25519,
                &session,
            )?;
            copies.push(EnvelopeCopy {
                user_id: peer.user_id.clone(),
                device_id: peer.device_id,
                kind: "ratchet".to_owned(),
                olm_type,
                body,
                handshake: None,
            });
            continue;
        }
        let one_time_public = peer
            .one_time_pre_key
            .as_ref()
            .ok_or(err("no-one-time-prekey"))?;
        let one_time = Curve25519PublicKey::from_slice(&unb64(&one_time_public.public_key)?)
            .map_err(|_| err("invalid-bundle"))?;
        let (agreement, ratchet) = agree_as_alice(&account, peer, &one_time)?;
        let mut root = agreement.root;
        let mut chain = agreement.chain;
        let mut ratchet_secret = ratchet.to_bytes();
        let session_keys = session_keys(
            &account.identity_keys().curve25519,
            &agreement.ephemeral,
            &one_time,
        );
        let mut session = Session::from_root_key_material(
            SessionConfig::version_1(),
            session_keys,
            &root,
            &chain,
            ratchet_secret.as_ref(),
        );
        root.zeroize();
        chain.zeroize();
        ratchet_secret.zeroize();
        let message = session.encrypt(&clear).map_err(|_| err("encrypt-failed"))?;
        let (olm_type, body) = olm_parts(&message);
        save_session(
            &mut state,
            &peer.user_id,
            peer.device_id,
            &peer.identity_ed25519,
            &session,
        )?;
        copies.push(EnvelopeCopy {
            user_id: peer.user_id.clone(),
            device_id: peer.device_id,
            kind: "initial".to_owned(),
            olm_type,
            body,
            handshake: Some(Handshake {
                ephemeral_key: b64(agreement.ephemeral.as_bytes()),
                kem_ciphertext: b64(&agreement.kem_ciphertext),
                signed_pre_key_id: peer.signed_pre_key_id,
                one_time_pre_key_id: one_time_public.id,
                kyber_pre_key_id: peer.kyber_pre_key_id,
                identity_ed25519: b64(account.identity_keys().ed25519.as_bytes()),
                identity_x25519: b64(account.identity_keys().curve25519.as_bytes()),
                identity_x25519_sig: sign(&account, account.identity_keys().curve25519.as_bytes()),
            }),
        });
    }
    let envelope = Envelope {
        v: ENVELOPE_VERSION,
        alg: alg_object(),
        sender: EnvelopeSender {
            user_id: sender_user_id.to_owned(),
            device_id: sender_device_id,
            identity_ed25519: b64(account.identity_keys().ed25519.as_bytes()),
        },
        copies,
    };
    serde_json::to_string(&json!({ "state": state, "envelope": envelope }))
        .map_err(|_| err("invalid-state"))
}

pub fn decrypt(
    state_json: &str,
    local_user_id: &str,
    local_device_id: u32,
    envelope_json: &str,
    accept_identity_change: bool,
) -> Result<String, CryptoError> {
    validate_id(local_user_id)?;
    validate_device(local_device_id)?;
    let mut state = parse_state(state_json)?;
    let envelope: Envelope =
        serde_json::from_str(envelope_json).map_err(|_| err("invalid-envelope"))?;
    if envelope.v != ENVELOPE_VERSION || envelope.alg != alg_object() {
        return Err(err("unsupported-version"));
    }
    validate_id(&envelope.sender.user_id)?;
    validate_device(envelope.sender.device_id)?;
    let copy = envelope
        .copies
        .iter()
        .find(|copy| copy.user_id == local_user_id && copy.device_id == local_device_id)
        .ok_or(err("not-for-this-device"))?;
    check_identity(
        &mut state,
        &envelope.sender.user_id,
        envelope.sender.device_id,
        &envelope.sender.identity_ed25519,
        accept_identity_change,
    )?;

    let existing = load_session(
        &state,
        &envelope.sender.user_id,
        envelope.sender.device_id,
        &envelope.sender.identity_ed25519,
    )?;

    // 双方同时发出第一条 initial 时，各有一条出站会话。入站握手照常解开，
    // 再按 session id 的字典序留下较小的那条，两端会收敛到同一条棘轮。
    let plaintext = if copy.kind == "initial" {
        let handshake = copy.handshake.as_ref().ok_or(err("invalid-envelope"))?;
        if handshake.identity_ed25519 != envelope.sender.identity_ed25519 {
            return Err(err("bad-signature"));
        }
        let account = open_account(&state)?;
        let (mut root, mut chain, ephemeral) = agree_as_bob(&state, &account, handshake)?;
        let message = olm_from_parts(copy.olm_type, &copy.body)?;
        let one_time = state
            .one_time_pre_keys
            .iter()
            .find(|item| item.id == handshake.one_time_pre_key_id)
            .ok_or(err("unknown-prekey"))?;
        let one_time_public = x25519_public(&Curve25519SecretKey::from_slice(&unb64_exact(
            &one_time.secret_b64,
        )?));
        let alice_identity = Curve25519PublicKey::from_slice(&unb64(&handshake.identity_x25519)?)
            .map_err(|_| err("invalid-envelope"))?;
        let mut inbound = Session::from_root_key_material_inbound(
            SessionConfig::version_1(),
            session_keys(&alice_identity, &ephemeral, &one_time_public),
            &root,
            &chain,
            ratchet_public(&message),
        );
        let bytes = match inbound.decrypt(&message) {
            Ok(bytes) => bytes,
            Err(_) => {
                root.zeroize();
                chain.zeroize();
                return Err(err("decrypt-failed"));
            }
        };
        root.zeroize();
        chain.zeroize();
        let text = open_payload(&bytes)?;
        state
            .one_time_pre_keys
            .retain(|item| item.id != handshake.one_time_pre_key_id);
        let chosen = match existing {
            Some(current) if current.session_id() < inbound.session_id() => current,
            _ => inbound,
        };
        save_session(
            &mut state,
            &envelope.sender.user_id,
            envelope.sender.device_id,
            &envelope.sender.identity_ed25519,
            &chosen,
        )?;
        text
    } else if copy.kind == "ratchet" {
        let mut session = existing.ok_or(err("invalid-envelope"))?;
        let message = olm_from_parts(copy.olm_type, &copy.body)?;
        let bytes = session
            .decrypt(&message)
            .map_err(|_| err("decrypt-failed"))?;
        save_session(
            &mut state,
            &envelope.sender.user_id,
            envelope.sender.device_id,
            &envelope.sender.identity_ed25519,
            &session,
        )?;
        open_payload(&bytes)?
    } else {
        return Err(err("invalid-envelope"));
    };

    serde_json::to_string(&json!({ "state": state, "plaintext": plaintext }))
        .map_err(|_| err("invalid-state"))
}

pub fn safety_number(local_json: &str, remote_json: &str) -> Result<String, CryptoError> {
    let local: Vec<String> = serde_json::from_str(local_json).map_err(|_| err("invalid-state"))?;
    let remote: Vec<String> =
        serde_json::from_str(remote_json).map_err(|_| err("invalid-state"))?;
    if local.is_empty() || remote.is_empty() {
        return Err(err("invalid-state"));
    }
    Ok(safety::safety_number(local, remote))
}

pub fn envelope_contains_plaintext(envelope_json: &str, plaintext: &str) -> bool {
    envelope_json.contains(plaintext)
}
