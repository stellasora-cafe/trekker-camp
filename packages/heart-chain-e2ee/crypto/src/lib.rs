/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

//! Device-held 心链 1:1 cryptography.
//!
//! Identity keys, ratchet state and one-time prekey secrets stay in the JSON
//! this crate returns to the caller. The caller is the user's device. Nothing
//! here uploads those secrets, and the envelope is ciphertext plus public
//! handshake material.

mod protocol;
mod rng;
mod safety;

pub use protocol::{
    decrypt, encrypt, envelope_contains_plaintext, generate_device, has_session, local_identity,
    public_bundle, replenish, safety_number,
};

#[cfg(target_arch = "wasm32")]
mod wasm_api {
    use wasm_bindgen::prelude::*;

    fn js_err(error: crate::protocol::CryptoError) -> JsValue {
        JsValue::from_str(error.code)
    }

    #[wasm_bindgen(js_name = heartChainGenerateDevice)]
    pub fn heart_chain_generate_device() -> Result<String, JsValue> {
        crate::generate_device(20).map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainReplenish)]
    pub fn heart_chain_replenish(state_json: &str, count: u32) -> Result<String, JsValue> {
        crate::replenish(state_json, count).map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainHasSession)]
    pub fn heart_chain_has_session(
        state_json: &str,
        user_id: &str,
        device_id: u32,
        identity_ed25519: &str,
    ) -> Result<bool, JsValue> {
        crate::has_session(state_json, user_id, device_id, identity_ed25519).map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainPublicBundle)]
    pub fn heart_chain_public_bundle(state_json: &str) -> Result<String, JsValue> {
        crate::public_bundle(state_json).map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainLocalIdentity)]
    pub fn heart_chain_local_identity(state_json: &str) -> Result<String, JsValue> {
        crate::local_identity(state_json).map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainEncrypt)]
    pub fn heart_chain_encrypt(
        state_json: &str,
        sender_user_id: &str,
        sender_device_id: u32,
        bundles_json: &str,
        plaintext: &str,
        accept_identity_change: bool,
    ) -> Result<String, JsValue> {
        crate::encrypt(
            state_json,
            sender_user_id,
            sender_device_id,
            bundles_json,
            plaintext,
            accept_identity_change,
        )
        .map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainDecrypt)]
    pub fn heart_chain_decrypt(
        state_json: &str,
        local_user_id: &str,
        local_device_id: u32,
        envelope_json: &str,
        accept_identity_change: bool,
    ) -> Result<String, JsValue> {
        crate::decrypt(
            state_json,
            local_user_id,
            local_device_id,
            envelope_json,
            accept_identity_change,
        )
        .map_err(js_err)
    }

    #[wasm_bindgen(js_name = heartChainSafetyNumber)]
    pub fn heart_chain_safety_number(
        local_json: &str,
        remote_json: &str,
    ) -> Result<String, JsValue> {
        crate::safety_number(local_json, remote_json).map_err(js_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn device() -> Value {
        serde_json::from_str(&generate_device(2).unwrap()).unwrap()
    }

    fn peer_bundle(user_id: &str, device_id: u32, bundle: &Value, one_time_index: usize) -> Value {
        let mut peer = bundle.clone();
        peer["userId"] = json!(user_id);
        peer["deviceId"] = json!(device_id);
        peer["oneTimePreKey"] = bundle["oneTimePreKeys"][one_time_index].clone();
        peer.as_object_mut().unwrap().remove("oneTimePreKeys");
        peer.as_object_mut().unwrap().remove("registrationId");
        peer
    }

    #[test]
    fn roundtrip_hides_plaintext_and_ratchets() {
        let alice = device();
        let bob = device();
        let plaintext = "旅人营地心链：服务器看不到这句话";
        let bob_bundle = peer_bundle("bob", 1, &bob["bundle"], 0);
        let encrypted = serde_json::from_str::<Value>(
            &encrypt(
                &alice["state"].to_string(),
                "alice",
                1,
                &json!([bob_bundle]).to_string(),
                plaintext,
                false,
            )
            .unwrap(),
        )
        .unwrap();

        let envelope = &encrypted["envelope"];
        assert!(!envelope.to_string().contains(plaintext));
        assert_eq!(envelope["copies"][0]["type"], "initial");
        assert_eq!(envelope["alg"]["ratchet"], "vodozemac-double-ratchet");
        assert_eq!(envelope["alg"]["kem"], "X25519+ML-KEM-1024");
        assert!(!envelope.to_string().contains("accountPickle"));

        let decrypted = serde_json::from_str::<Value>(
            &decrypt(
                &bob["state"].to_string(),
                "bob",
                1,
                &envelope.to_string(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(decrypted["plaintext"], plaintext);

        let second = "第二条只走棘轮";
        let again = serde_json::from_str::<Value>(
            &encrypt(
                &encrypted["state"].to_string(),
                "alice",
                1,
                &json!([peer_bundle("bob", 1, &bob["bundle"], 1)]).to_string(),
                second,
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(again["envelope"]["copies"][0]["type"], "ratchet");
        assert!(again["envelope"]["copies"][0].get("handshake").is_none());
        let second_clear = serde_json::from_str::<Value>(
            &decrypt(
                &decrypted["state"].to_string(),
                "bob",
                1,
                &again["envelope"].to_string(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(second_clear["plaintext"], second);

        let reply_bundle = peer_bundle("alice", 1, &alice["bundle"], 0);
        let reply = serde_json::from_str::<Value>(
            &encrypt(
                &second_clear["state"].to_string(),
                "bob",
                1,
                &json!([reply_bundle]).to_string(),
                "收到",
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(reply["envelope"]["copies"][0]["type"], "ratchet");
        let reply_clear = serde_json::from_str::<Value>(
            &decrypt(
                &again["state"].to_string(),
                "alice",
                1,
                &reply["envelope"].to_string(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(reply_clear["plaintext"], "收到");
    }

    #[test]
    fn tampered_kem_ciphertext_does_not_decrypt() {
        let alice = device();
        let bob = device();
        let bundle = peer_bundle("bob", 1, &bob["bundle"], 0);
        let encrypted = serde_json::from_str::<Value>(
            &encrypt(
                &alice["state"].to_string(),
                "alice",
                1,
                &json!([bundle]).to_string(),
                "不要被改掉",
                false,
            )
            .unwrap(),
        )
        .unwrap();
        let mut envelope = encrypted["envelope"].clone();
        let mut kem = envelope["copies"][0]["handshake"]["kemCiphertext"]
            .as_str()
            .unwrap()
            .to_owned();
        kem.replace_range(0..4, "AAAA");
        envelope["copies"][0]["handshake"]["kemCiphertext"] = json!(kem);
        let error = decrypt(
            &bob["state"].to_string(),
            "bob",
            1,
            &envelope.to_string(),
            false,
        )
        .unwrap_err();
        assert!(
            error.code == "decrypt-failed"
                || error.code == "non-contributory"
                || error.code == "invalid-encoding"
        );
    }

    #[test]
    fn bad_signature_is_rejected() {
        let alice = device();
        let bob = device();
        let mut bundle = peer_bundle("bob", 1, &bob["bundle"], 0);
        bundle["signedPreKeySig"] = json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        let error = encrypt(
            &alice["state"].to_string(),
            "alice",
            1,
            &json!([bundle]).to_string(),
            "hi",
            false,
        )
        .unwrap_err();
        assert_eq!(error.code, "bad-signature");
    }

    #[test]
    fn identity_change_requires_explicit_acceptance() {
        let alice = device();
        let bob = device();
        let replacement = device();
        let first = peer_bundle("bob", 1, &bob["bundle"], 0);
        let encrypted = serde_json::from_str::<Value>(
            &encrypt(
                &alice["state"].to_string(),
                "alice",
                1,
                &json!([first]).to_string(),
                "第一次",
                false,
            )
            .unwrap(),
        )
        .unwrap();
        let changed = peer_bundle("bob", 1, &replacement["bundle"], 0);
        let rejected = encrypt(
            &encrypted["state"].to_string(),
            "alice",
            1,
            &json!([changed.clone()]).to_string(),
            "第二次",
            false,
        )
        .unwrap_err();
        assert_eq!(rejected.code, "identity-changed");
        assert!(has_session(
            &encrypted["state"].to_string(),
            "bob",
            1,
            bob["bundle"]["identityEd25519"].as_str().unwrap(),
        )
        .unwrap());
        assert!(!has_session(
            &encrypted["state"].to_string(),
            "bob",
            1,
            replacement["bundle"]["identityEd25519"].as_str().unwrap(),
        )
        .unwrap());
        let accepted = encrypt(
            &encrypted["state"].to_string(),
            "alice",
            1,
            &json!([changed]).to_string(),
            "第二次",
            true,
        );
        assert!(accepted.is_ok());
    }

    #[test]
    fn safety_number_is_symmetric_and_covers_every_device() {
        let left = json!(["b", "a"]).to_string();
        let right = json!(["d", "c"]).to_string();
        let forward = safety_number(&left, &right).unwrap();
        let backward = safety_number(
            &json!(["c", "d"]).to_string(),
            &json!(["a", "b"]).to_string(),
        )
        .unwrap();
        assert_eq!(forward, backward);
        assert_eq!(forward.split_whitespace().count(), 12);
        assert_ne!(
            forward,
            safety_number(&left, &json!(["c"]).to_string()).unwrap()
        );
    }

    #[test]
    fn simultaneous_initial_messages_converge() {
        let alice = device();
        let bob = device();
        let to_bob = peer_bundle("bob", 1, &bob["bundle"], 0);
        let to_alice = peer_bundle("alice", 1, &alice["bundle"], 0);
        let from_alice = serde_json::from_str::<Value>(
            &encrypt(
                &alice["state"].to_string(),
                "alice",
                1,
                &json!([to_bob]).to_string(),
                "甲",
                false,
            )
            .unwrap(),
        )
        .unwrap();
        let from_bob = serde_json::from_str::<Value>(
            &encrypt(
                &bob["state"].to_string(),
                "bob",
                1,
                &json!([to_alice]).to_string(),
                "乙",
                false,
            )
            .unwrap(),
        )
        .unwrap();
        let alice_state = serde_json::from_str::<Value>(
            &decrypt(
                &from_alice["state"].to_string(),
                "alice",
                1,
                &from_bob["envelope"].to_string(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        let bob_state = serde_json::from_str::<Value>(
            &decrypt(
                &from_bob["state"].to_string(),
                "bob",
                1,
                &from_alice["envelope"].to_string(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(alice_state["plaintext"], "乙");
        assert_eq!(bob_state["plaintext"], "甲");
        let next = serde_json::from_str::<Value>(
            &encrypt(
                &alice_state["state"].to_string(),
                "alice",
                1,
                &json!([peer_bundle("bob", 1, &bob["bundle"], 1)]).to_string(),
                "丙",
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(next["envelope"]["copies"][0]["type"], "ratchet");
        let opened = serde_json::from_str::<Value>(
            &decrypt(
                &bob_state["state"].to_string(),
                "bob",
                1,
                &next["envelope"].to_string(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(opened["plaintext"], "丙");
    }

    #[test]
    fn empty_plaintext_is_rejected() {
        let alice = device();
        let bob = device();
        let bundle = peer_bundle("bob", 1, &bob["bundle"], 0);
        let error = encrypt(
            &alice["state"].to_string(),
            "alice",
            1,
            &json!([bundle]).to_string(),
            "",
            false,
        )
        .unwrap_err();
        assert_eq!(error.code, "empty-plaintext");
    }
}
