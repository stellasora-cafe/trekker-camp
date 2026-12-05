/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { bytes, compareBytes, constantTimeEqual, decodeCbor, encodeCbor, requireValid, sameCbor, uint } from './cbor.js';
import { domainEncode, sha384 } from './domain.js';
import type { Uint } from './cbor.js';
import type { HybridPair } from './pqc.js';

export type Contact = readonly [string, Uint, HybridPair];
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(data: Uint8Array) {
	let bits = 0;
	let accumulator = 0;
	let result = '';
	for (const byte of data) {
		accumulator = (accumulator << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			result += alphabet[(accumulator >>> bits) & 31];
		}
	}
	if (bits) result += alphabet[(accumulator << (5 - bits)) & 31];
	return result;
}

function validate(contact: Contact) {
	requireValid(contact.length === 3 && typeof contact[0] === 'string' && contact[0].length > 0 && new TextEncoder().encode(contact[0]).length <= 64);
	uint(contact[1]);
	requireValid(contact[2].length === 2);
	bytes(contact[2][0], 32);
	bytes(contact[2][1], 1952);
}

export function formatPublicContactCode(origin: string, contact: Contact) {
	validate(contact);
	const digest = sha384(domainEncode(origin, 'contact', contact)).subarray(0, 20);
	return 'HL1-' + base32(digest).match(/.{4}/g)!.join('-');
}

function sorted(a: Contact, b: Contact) {
	validate(a);
	validate(b);
	requireValid(a[0] !== b[0]);
	return compareBytes(encodeCbor(a[0]), encodeCbor(b[0])) < 0 ? [a, b] : [b, a];
}

export function computeCompareDigest(origin: string, a: Contact, b: Contact) {
	return sha384(domainEncode(origin, 'compare', sorted(a, b))).slice(0, 20);
}

export function encodeContactQrPayload(origin: string, first: Contact, second: Contact) {
	requireValid(new TextEncoder().encode(origin).length <= 255);
	const [a, b] = sorted(first, second);
	return encodeCbor([1, origin, a[0], a[1], b[0], b[1], computeCompareDigest(origin, a, b)]);
}

export function decodeAndVerifyContactQrPayload(data: Uint8Array, origin: string, first: Contact, second: Contact) {
	requireValid(data.length <= 448);
	const payload = decodeCbor(data);
	requireValid(Array.isArray(payload) && payload.length === 7 && sameCbor(payload.slice(0, 2), [1, origin]));
	requireValid(constantTimeEqual(data, encodeContactQrPayload(origin, first, second)), 'Contact mismatch');
	return payload;
}
