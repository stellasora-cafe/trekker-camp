/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { fromBase64Url } from '@trekker-camp/heartlink-crypto';

const PREFIX = 'hl-srv-v1:';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
export const MAX_STORED_ROOM_TEXT_LENGTH = 4096;

function serverSeed(): Uint8Array | null {
	const raw = process.env.HEARTLINK_DELIVERY_SEED;
	if (raw) {
		try {
			const decoded = fromBase64Url(raw);
			if (decoded.length >= 32) return decoded;
		} catch {
			return null;
		}
	}
	if (process.env.NODE_ENV === 'test') {
		return new Uint8Array(64).fill(1);
	}
	return null;
}

function deriveRoomKey(seed: Uint8Array, origin: string, roomId: string): Buffer {
	return Buffer.from(hkdfSync('sha256', seed, origin, `camp-room-at-rest-v1:${roomId}`, 32));
}

export function encryptRoomTextAtRest(origin: string, roomId: string, text: string | null): string | null {
	if (text == null || text === '') return text;
	const seed = serverSeed();
	if (!seed) return text;
	const key = deriveRoomKey(seed, origin, roomId);
	const iv = randomBytes(IV_LENGTH);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(Buffer.from(`${origin}:${roomId}`, 'utf8'));
	const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
	const tag = cipher.getAuthTag();
	return PREFIX + Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

export function decryptRoomTextAtRest(origin: string, roomId: string | null | undefined, stored: string | null): string | null {
	if (stored == null || !roomId || !stored.startsWith(PREFIX)) return stored;
	const seed = serverSeed();
	if (!seed) return stored;
	try {
		const raw = Buffer.from(stored.slice(PREFIX.length), 'base64url');
		if (raw.length < IV_LENGTH + TAG_LENGTH) return stored;
		const iv = raw.subarray(0, IV_LENGTH);
		const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
		const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);
		const key = deriveRoomKey(seed, origin, roomId);
		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAAD(Buffer.from(`${origin}:${roomId}`, 'utf8'));
		decipher.setAuthTag(tag);
		return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
	} catch {
		return stored;
	}
}
