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
	const params = {
		name: 'AES-GCM',
		iv: hkdfSha256(secret, origin, 'nonce', t, 12),
		additionalData: domainEncode(origin, 'seal', [t, commitment]),
		tagLength: 128,
	};
	return {
		commitment,
		key: hkdfSha256(secret, origin, 'aes', t),
		params,
	};
}

export function isWebCryptoBuffer(input: Uint8Array): input is Uint8Array<ArrayBuffer> {
	return input.buffer instanceof ArrayBuffer && !input.buffer.resizable;
}

export async function sealWithSalt(secret: Uint8Array, origin: string, ctx: Cbor, plaintext: Uint8Array, salt: Uint8Array): Promise<Sealed> {
	bytes(plaintext);
	const { commitment, key, params } = deriveSealParameters(secret, origin, ctx, salt);
	let aes: CryptoKey;
	try {
		aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
	} finally {
		key.fill(0);
	}
	const input = isWebCryptoBuffer(plaintext) ? plaintext : new Uint8Array(plaintext);
	try {
		const ciphertext = await crypto.subtle.encrypt(params, aes, input);
		return [salt.slice(), commitment, new Uint8Array(ciphertext)];
	} finally {
		if (input !== plaintext) input.fill(0);
	}
}
