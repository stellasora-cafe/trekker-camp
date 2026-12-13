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
import { wasmCall, wasmVerify } from './wasm.js';
import type { Cbor } from './cbor.js';

const label = Uint8Array.of(0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c);

function expand(secretKey: Uint8Array) {
	const seed = shake256(secretKey, { dkLen: 96 });
	try {
		const kem = ml_kem768.keygen(seed.subarray(0, 64));
		return { kem, scalar: seed.slice(64) };
	} finally {
		seed.fill(0);
	}
}

export function xwingKeyGenFromSeed(seed: Uint8Array) {
	bytes(seed, 32);
	const accelerated = wasmCall('xwing_keygen_from_seed', [seed], [1216]);
	if (accelerated) return { publicKey: accelerated[0], secretKey: new Uint8Array(seed) };
	const { kem, scalar } = expand(seed);
	try {
		const publicKey = concat(kem.publicKey, x25519.getPublicKey(scalar));
		return { publicKey, secretKey: new Uint8Array(seed) };
	} finally {
		kem.secretKey.fill(0);
		scalar.fill(0);
	}
}

export function xwingKeyGen() {
	const seed = randomBytes(32);
	try {
		return xwingKeyGenFromSeed(seed);
	} finally {
		seed.fill(0);
	}
}

function combine(pq: Uint8Array, dh: Uint8Array, ctX: Uint8Array, pkX: Uint8Array) {
	return sha3_256.create().update(pq).update(dh).update(ctX).update(pkX).update(label).digest();
}

export function xwingEncapsulateDerand(publicKey: Uint8Array, seed: Uint8Array) {
	bytes(publicKey, 1216);
	bytes(seed, 64);
	const accelerated = wasmCall('xwing_encaps_derand', [publicKey, seed], [1120, 32]);
	if (accelerated) return { ciphertext: accelerated[0], sharedSecret: accelerated[1] };
	const pkX = publicKey.subarray(1184);
	const scalar = seed.subarray(32);
	const ctX = x25519.getPublicKey(scalar);
	const dh = x25519.getSharedSecret(scalar, pkX);
	let kemShared: Uint8Array | undefined;
	try {
		const pq = ml_kem768.encapsulate(publicKey.subarray(0, 1184), seed.subarray(0, 32));
		kemShared = pq.sharedSecret;
		return { ciphertext: concat(pq.cipherText, ctX), sharedSecret: combine(kemShared, dh, ctX, pkX) };
	} finally {
		kemShared?.fill(0);
		dh.fill(0);
	}
}

export function xwingEncapsulate(publicKey: Uint8Array) {
	const seed = randomBytes(64);
	try {
		return xwingEncapsulateDerand(publicKey, seed);
	} finally {
		seed.fill(0);
	}
}

export function xwingDecapsulate(secretKey: Uint8Array, ciphertext: Uint8Array) {
	bytes(ciphertext, 1120);
	bytes(secretKey, 32);
	const accelerated = wasmCall('xwing_decaps', [secretKey, ciphertext], [32]);
	if (accelerated) return accelerated[0];
	const { kem, scalar } = expand(secretKey);
	try {
		const ctX = ciphertext.subarray(1088);
		let dh: Uint8Array;
		try {
			dh = x25519.getSharedSecret(scalar, ctX);
		} catch {
			dh = new Uint8Array(32);
		}
		let kemShared: Uint8Array | undefined;
		try {
			kemShared = ml_kem768.decapsulate(ciphertext.subarray(0, 1088), kem.secretKey);
			return combine(kemShared, dh, ctX, x25519.getPublicKey(scalar));
		} finally {
			kemShared?.fill(0);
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
	const ed = wasmCall('ed25519_keygen', [edSeed], [32])?.[0] ?? ed25519.getPublicKey(edSeed);
	const accelerated = wasmCall('mldsa65_keygen', [dsaSeed], [1952, 4032]);
	if (accelerated) return { publicKey: [ed, accelerated[0]], secretKey: [new Uint8Array(edSeed), accelerated[1]] };
	const dsa = ml_dsa65.keygen(dsaSeed);
	return { publicKey: [ed, dsa.publicKey], secretKey: [new Uint8Array(edSeed), dsa.secretKey] };
}

export function hybridSign(origin: string, role: string, fields: Cbor, secretKey: HybridPair): HybridPair {
	const input = domainEncode(origin, role, fields);
	const edKey = secretKey[0];
	const ed = (edKey instanceof Uint8Array && edKey.length === 32
		? wasmCall('ed25519_sign', [edKey, input], [64], input.length)?.[0] : undefined) ?? ed25519.sign(input, edKey);
	const dsaKey = secretKey[1];
	const dsa = (dsaKey instanceof Uint8Array && dsaKey.length === 4032
		? wasmCall('mldsa65_sign', [dsaKey, input], [3309], input.length)?.[0] : undefined) ?? ml_dsa65.sign(input, dsaKey, { extraEntropy: false });
	return [ed, dsa];
}

export function hybridVerify(origin: string, role: string, fields: Cbor, sig: HybridPair, publicKey: HybridPair): boolean {
	try {
		if (sig.length !== 2 || publicKey.length !== 2) return false;
		const input = domainEncode(origin, role, fields);
		// Noble's non-ZIP215 mode checks the cofactored verification equation.
		const edOk = ed25519.verify(sig[0], input, publicKey[0], { zip215: false });
		bytes(sig[1], 3309);
		bytes(publicKey[1], 1952);
		const pqOk = wasmVerify(publicKey[1], input, sig[1]) ?? ml_dsa65.verify(sig[1], input, publicKey[1]);
		return edOk && pqOk;
	} catch {
		return false;
	}
}
