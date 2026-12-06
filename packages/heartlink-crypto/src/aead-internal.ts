/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { bytes } from './cbor.js';
import { domainEncode, hkdfSha256 } from './domain.js';
import type { Cbor } from './cbor.js';
import type { Sealed } from './aead.js';

export function deriveSealParameters(secret: Uint8Array, origin: string, ctx: Cbor, salt: Uint8Array) {
	bytes(secret, 32);
	bytes(salt, 16);
	const t = [ctx, salt];
	const commitment = hkdfSha256(secret, origin, 'key-commit', t);
	return {
		commitment,
		key: hkdfSha256(secret, origin, 'aes', t),
		params: { name: 'AES-GCM', iv: Uint8Array.from(hkdfSha256(secret, origin, 'nonce', t, 12)), additionalData: domainEncode(origin, 'seal', [t, commitment]), tagLength: 128 },
	};
}

export async function sealWithSalt(secret: Uint8Array, origin: string, ctx: Cbor, plaintext: Uint8Array, salt: Uint8Array): Promise<Sealed> {
	const { commitment, key, params } = deriveSealParameters(secret, origin, ctx, salt);
	const rawKey = Uint8Array.from(key);
	let aes: CryptoKey;
	try {
		aes = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
	} finally {
		key.fill(0);
		rawKey.fill(0);
	}
	const rawPlain = Uint8Array.from(plaintext);
	try {
		const ciphertext = await crypto.subtle.encrypt(params, aes, rawPlain);
		return [salt.slice(), commitment, new Uint8Array(ciphertext)];
	} finally {
		rawPlain.fill(0);
	}
}
