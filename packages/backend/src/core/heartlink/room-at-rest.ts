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

// Bind requests to their own message IDs so legacy v0 DMs keep their original representation.
export function textStorageScope(message: { id: string; toRoomId: string | null; kind?: string | null }) {
	return message.toRoomId ?? (message.kind === 'request' ? 'dm-request:' + message.id : null);
}

function deriveRoomKey(origin: string, roomId: string): Buffer {
	const raw = process.env.HEARTLINK_DELIVERY_SEED;
	const seed = raw ? fromBase64Url(raw) : process.env.NODE_ENV === 'test' ? new Uint8Array(64).fill(1) : null;
	try {
		if (seed?.length !== 64) throw new Error('Missing or invalid Heartlink delivery signing seed.');
		return Buffer.from(hkdfSync('sha256', seed, origin, `camp-room-at-rest-v1:${roomId}`, 32));
	} finally {
		seed?.fill(0);
	}
}

export function encryptRoomTextAtRest(origin: string, roomId: string, text: string | null): string | null {
	if (text == null || text === '') return text;
	const key = deriveRoomKey(origin, roomId);
	try {
		const iv = randomBytes(IV_LENGTH);
		const cipher = createCipheriv('aes-256-gcm', key, iv);
		cipher.setAAD(Buffer.from(`${origin}:${roomId}`, 'utf8'));
		const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
		return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
	} finally {
		key.fill(0);
	}
}

export function decryptRoomTextAtRest(origin: string, roomId: string | null | undefined, stored: string | null): string | null {
	return decryptRoomText(origin, roomId, stored);
}

// Reuse derived keys within one search page only. Never cache plaintext or keys across requests.
export function findRoomTextMatches(origin: string, rows: { id: string; toRoomId: string | null; text: string | null }[], needle: string, limit: number): string[] {
	const keys = new Map<string, Buffer>();
	const matches: string[] = [];
	try {
		for (const row of rows) {
			const plain = decryptRoomText(origin, textStorageScope(row), row.text, keys);
			if (!plain?.toLowerCase().includes(needle)) continue;
			matches.push(row.id);
			if (matches.length === limit) break;
		}
		return matches;
	} finally {
		for (const key of keys.values()) key.fill(0);
	}
}

function decryptRoomText(origin: string, roomId: string | null | undefined, stored: string | null, keys?: Map<string, Buffer>): string | null {
	if (stored == null || !roomId || !stored.startsWith(PREFIX)) return stored;
	let key: Buffer | undefined;
	try {
		const raw = Buffer.from(stored.slice(PREFIX.length), 'base64url');
		if (raw.length < IV_LENGTH + TAG_LENGTH) return null;
		key = keys?.get(roomId) ?? deriveRoomKey(origin, roomId);
		keys?.set(roomId, key);
		const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_LENGTH));
		decipher.setAAD(Buffer.from(`${origin}:${roomId}`, 'utf8'));
		decipher.setAuthTag(raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
		return Buffer.concat([decipher.update(raw.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString('utf8');
	} catch {
		return null;
	} finally {
		if (!keys) key?.fill(0);
	}
}
