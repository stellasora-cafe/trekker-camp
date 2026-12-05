/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as crypto from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { HEART_CHAIN_ALG, assertHeartChainEnvelope, assertPublicBundle, redactHeartChainPush, verifyBundleSignatures } from '@/core/heart-chain/envelope.js';

const FROM = 'alice';
const TO = 'bob';

function b64(bytes: Buffer): string {
	return bytes.toString('base64').replace(/=+$/g, '');
}

function envelope(overrides: Record<string, unknown> = {}) {
	const identity = crypto.randomBytes(32);
	return {
		v: 1,
		alg: { ...HEART_CHAIN_ALG },
		sender: { userId: FROM, deviceId: 1, identityEd25519: b64(identity) },
		copies: [{
			userId: TO,
			deviceId: 1,
			type: 'ratchet',
			olmType: 0,
			body: b64(crypto.randomBytes(32)),
		}],
		...overrides,
	};
}

describe('heart-chain envelope', () => {
	test('accepts a versioned ratchet copy and rejects a third party', () => {
		const value = envelope();
		expect(assertHeartChainEnvelope(value, FROM, TO).copies).toHaveLength(1);
		expect(() => assertHeartChainEnvelope({
			...value,
			copies: [{ ...value.copies[0], userId: 'mallory' }],
		}, FROM, TO)).toThrow(/invalid-copies/);
	});

	test('rejects an unknown algorithm and a ratchet handshake', () => {
		const value = envelope();
		expect(() => assertHeartChainEnvelope({ ...value, alg: { ...HEART_CHAIN_ALG, kem: 'ML-KEM-1024' } }, FROM, TO)).toThrow(/unsupported-version/);
		expect(() => assertHeartChainEnvelope({
			...value,
			copies: [{ ...value.copies[0], handshake: { ephemeralKey: 'aa' } }],
		}, FROM, TO)).toThrow(/invalid-handshake/);
	});

	test('push redaction drops plaintext and ciphertext', () => {
		const redacted = redactHeartChainPush({
			id: '1',
			text: '秘密',
			fileId: 'file',
			e2ee: envelope(),
		});
		expect(redacted.text).toBeNull();
		expect(redacted.fileId).toBeNull();
		expect(redacted.e2ee).toEqual({ v: 1 });
		expect(JSON.stringify(redacted)).not.toContain('秘密');
	});

	test('bundle signatures are checked against the raw key bytes', () => {
		const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
		const identity = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
		const x25519 = crypto.randomBytes(32);
		const signedPreKey = crypto.randomBytes(32);
		const kyber = crypto.randomBytes(1568);
		const sign = (message: Buffer) => crypto.sign(null, message, privateKey);
		const bundle = {
			registrationId: 7,
			identityEd25519: b64(identity),
			identityX25519: b64(x25519),
			identityX25519Sig: b64(sign(x25519)),
			signedPreKeyId: 1,
			signedPreKey: b64(signedPreKey),
			signedPreKeySig: b64(sign(signedPreKey)),
			kyberPreKeyId: 1,
			kyberPublic: b64(kyber),
			kyberSig: b64(sign(kyber)),
			oneTimePreKeys: [],
		};
		expect(verifyBundleSignatures(assertPublicBundle(bundle))).toBe(true);
		expect(verifyBundleSignatures(assertPublicBundle({ ...bundle, kyberSig: b64(sign(signedPreKey)) }))).toBe(false);
	});
});
