/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { sha3_256, shake256 } from '@noble/hashes/sha3.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { bytes, concat } from './cbor.js';
import { domainEncode, randomBytes } from './domain.js';
import type { Cbor } from './cbor.js';

const label = Uint8Array.of(0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c);

function expand(secretKey: Uint8Array) {
	bytes(secretKey, 32);
	const seed = shake256(secretKey, { dkLen: 96 });
	const kem = ml_kem768.keygen(seed.subarray(0, 64));
	const scalar = seed.slice(64);
	seed.fill(0);
	return { kem, scalar };
}

export function xwingKeyGenFromSeed(seed: Uint8Array) {
	const { kem, scalar } = expand(seed);
	const publicKey = concat(kem.publicKey, x25519.getPublicKey(scalar));
	kem.secretKey.fill(0);
	scalar.fill(0);
	return { publicKey, secretKey: Uint8Array.from(seed) };
}

export function xwingKeyGen() {
	return xwingKeyGenFromSeed(randomBytes(32));
}

function combine(pq: Uint8Array, dh: Uint8Array, ctX: Uint8Array, pkX: Uint8Array) {
	try {
		return sha3_256.create().update(pq).update(dh).update(ctX).update(pkX).update(label).digest();
	} finally {
		pq.fill(0);
		dh.fill(0);
	}
}

export function xwingEncapsulateDerand(publicKey: Uint8Array, seed: Uint8Array) {
	bytes(publicKey, 1216);
	bytes(seed, 64);
	const pkX = publicKey.subarray(1184);
	const scalar = seed.subarray(32);
	const ctX = x25519.getPublicKey(scalar);
	const dh = x25519.getSharedSecret(scalar, pkX);
	const pq = ml_kem768.encapsulate(publicKey.subarray(0, 1184), seed.subarray(0, 32));
	return { ciphertext: concat(pq.cipherText, ctX), sharedSecret: combine(pq.sharedSecret, dh, ctX, pkX) };
}

export function xwingEncapsulate(publicKey: Uint8Array) {
	return xwingEncapsulateDerand(publicKey, randomBytes(64));
}

export function xwingDecapsulate(secretKey: Uint8Array, ciphertext: Uint8Array) {
	bytes(ciphertext, 1120);
	const { kem, scalar } = expand(secretKey);
	try {
		const ctX = ciphertext.subarray(1088);
		let dh: Uint8Array;
		try {
			dh = x25519.getSharedSecret(scalar, ctX);
		} catch {
			dh = new Uint8Array(32);
		}
		const kemShared = ml_kem768.decapsulate(ciphertext.subarray(0, 1088), kem.secretKey);
		try {
			return combine(kemShared, dh, ctX, x25519.getPublicKey(scalar));
		} finally {
			kemShared.fill(0);
			dh.fill(0);
		}
	} finally {
		kem.secretKey.fill(0);
		scalar.fill(0);
	}
}

export type HybridPair = readonly [Uint8Array, Uint8Array];

export function generateHybridSignKeyPair(edSeed: Uint8Array = randomBytes(32), dsaSeed: Uint8Array = randomBytes(32)): { publicKey: HybridPair; secretKey: HybridPair } {
	bytes(edSeed, 32);
	bytes(dsaSeed, 32);
	const dsa = ml_dsa65.keygen(dsaSeed);
	return { publicKey: [ed25519.getPublicKey(edSeed), dsa.publicKey], secretKey: [Uint8Array.from(edSeed), dsa.secretKey] };
}

export function hybridSign(origin: string, role: string, fields: Cbor, secretKey: HybridPair): HybridPair {
	const input = domainEncode(origin, role, fields);
	return [ed25519.sign(input, secretKey[0]), ml_dsa65.sign(input, secretKey[1], { extraEntropy: false })];
}

export function hybridVerify(origin: string, role: string, fields: Cbor, sig: HybridPair, publicKey: HybridPair): boolean {
	try {
		if (sig.length !== 2 || publicKey.length !== 2) return false;
		const input = domainEncode(origin, role, fields);
		const edOk = ed25519.verify(sig[0], input, publicKey[0], { zip215: false });
		const pqOk = ml_dsa65.verify(sig[1], input, publicKey[1]);
		return edOk && pqOk;
	} catch {
		return false;
	}
}
