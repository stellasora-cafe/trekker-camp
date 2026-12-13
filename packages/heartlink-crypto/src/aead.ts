/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { deriveSealParameters, isWebCryptoBuffer, sealWithSalt } from './aead-internal.js';
import { bytes, constantTimeEqual, requireValid } from './cbor.js';
import { randomBytes, sha384 } from './domain.js';
import { xwingDecapsulate, xwingEncapsulate } from './pqc.js';
import type { Cbor } from './cbor.js';

export type Sealed = readonly [Uint8Array, Uint8Array, Uint8Array];
export type Envelope = readonly [Uint8Array, Sealed];

export async function seal(secret: Uint8Array, origin: string, ctx: Cbor, plaintext: Uint8Array): Promise<Sealed> {
	return sealWithSalt(secret, origin, ctx, plaintext, randomBytes(16));
}

export async function open(secret: Uint8Array, origin: string, ctx: Cbor, sealed: Sealed): Promise<Uint8Array> {
	try {
		requireValid(sealed.length === 3);
		const [salt, expected, ciphertext] = sealed;
		bytes(expected, 32);
		bytes(ciphertext);
		const { commitment, key, params } = deriveSealParameters(secret, origin, ctx, salt);
		let aes: CryptoKey;
		try {
			requireValid(constantTimeEqual(expected, commitment));
			aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
		} finally {
			key.fill(0);
		}
		const input = isWebCryptoBuffer(ciphertext) ? ciphertext : new Uint8Array(ciphertext);
		return new Uint8Array(await crypto.subtle.decrypt(params, aes, input));
	} catch {
		throw new Error('Opening failed');
	}
}

export async function wrapKey(origin: string, publicKey: Uint8Array, keyBytes: Uint8Array, ctx: Cbor): Promise<Envelope> {
	const { sharedSecret, ciphertext } = xwingEncapsulate(publicKey);
	try {
		return [ciphertext, await seal(sharedSecret, origin, ['kem', ctx, sha384(publicKey), ciphertext], keyBytes)];
	} finally {
		sharedSecret.fill(0);
	}
}

export async function unwrapKey(origin: string, secretKey: Uint8Array, publicKey: Uint8Array, envelope: Envelope, ctx: Cbor) {
	try {
		requireValid(envelope.length === 2);
		bytes(publicKey, 1216);
		const [ciphertext, sealed] = envelope;
		const secret = xwingDecapsulate(secretKey, ciphertext);
		try {
			return await open(secret, origin, ['kem', ctx, sha384(publicKey), ciphertext], sealed);
		} finally {
			secret.fill(0);
		}
	} catch {
		throw new Error('Opening failed');
	}
}
