/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256, sha384 } from '@noble/hashes/sha2.js';
import { encodeCbor, requireValid } from './cbor.js';
import type { Cbor } from './cbor.js';

export { sha256, sha384 };
export { randomBytes } from './entropy.js';
export const PROTOCOL_VERSION = 1;
export const SUITE_ID = 1;

const isTrustworthyOrigin = (url: URL) => url.protocol === 'https:' || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'));

export function domainEncode(origin: string, label: string, fields: Cbor) {
	const url = new URL(origin);
	requireValid(isTrustworthyOrigin(url) && url.origin === origin && /^[\x21-\x7e]+$/.test(label));
	return encodeCbor(['trekker-heartlink', origin, PROTOCOL_VERSION, SUITE_ID, label, fields]);
}

export function hkdfSha256(secret: Uint8Array, origin: string, label: string, ctx: Cbor, length = 32) {
	const fields = [label, ctx];
	return hkdf(sha256, secret, sha384(domainEncode(origin, 'salt', fields)), domainEncode(origin, 'expand', fields), length);
}

export function hmacSha256(key: Uint8Array, data: Uint8Array) {
	return hmac(sha256, key, data);
}

export function hmacSha384(key: Uint8Array, data: Uint8Array) {
	return hmac(sha384, key, data);
}

export function hashStructure(value: Cbor) {
	return sha384(encodeCbor(value));
}

