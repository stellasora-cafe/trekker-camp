/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { decryptRoomTextAtRest, encryptRoomTextAtRest } from '@/core/heartlink/room-at-rest.js';

describe('room-at-rest', () => {
	const origin = 'https://camp.example';

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test.each([undefined, 'invalid!', Buffer.alloc(32).toString('base64url')])('never writes unencrypted chat when the delivery seed is unavailable (%s)', seed => {
		const encrypted = encryptRoomTextAtRest(origin, 'room', 'private');
		vi.stubEnv('NODE_ENV', 'production');
		vi.stubEnv('HEARTLINK_DELIVERY_SEED', seed);
		expect(() => encryptRoomTextAtRest(origin, 'room', 'private')).toThrow();
		expect(decryptRoomTextAtRest(origin, 'room', encrypted)).toBeNull();
		expect(decryptRoomTextAtRest(origin, 'room', 'legacy')).toBe('legacy');
	});

	test('encrypts room message text with server key and decrypts transparently for the same room', () => {
		const encrypted = encryptRoomTextAtRest(origin, 'room-1', '你好，旅人营地群聊！');
		expect(encrypted).not.toBeNull();
		expect(encrypted!.startsWith('hl-srv-v1:')).toBe(true);
		expect(encrypted).not.toContain('你好');
		expect(decryptRoomTextAtRest(origin, 'room-1', encrypted)).toBe('你好，旅人营地群聊！');
	});

	test('binds ciphertext to roomId via AAD and preserves legacy plaintext rows', () => {
		const encrypted = encryptRoomTextAtRest(origin, 'room-1', 'secret');
		expect(decryptRoomTextAtRest(origin, 'room-2', encrypted)).toBeNull();
		expect(decryptRoomTextAtRest(origin, 'room-1', 'legacy plain text')).toBe('legacy plain text');
		expect(encryptRoomTextAtRest(origin, 'room-1', null)).toBeNull();
	});
});
