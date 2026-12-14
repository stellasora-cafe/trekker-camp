/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { api, initTestDb, role, signup, successfulApiCall } from '../utils.js';
import { MiChatMessage } from '@/models/_.js';

describe('Camp direct message requests', () => {
	test('applies the selected privacy scope to strangers and both follow directions', async () => {
		const root = await signup({ username: 'root' });
		const a = await signup({ username: 'camp_dm_a' });
		const b = await signup({ username: 'camp_dm_b' });
		const check = async (expected: number) => {
			const result = await api('heartlink/dm/status', { userId: b.id }, a);
			expect(result.status).toBe(expected);
			if (expected === 200) expect(result.body).toEqual({ mode: 'request' });
		};
		const scope = async (chatScope: 'everyone' | 'followers' | 'following' | 'mutual' | 'none', expected: number) => {
			const saved = await successfulApiCall({ endpoint: 'i/update', parameters: { chatScope }, user: b });
			expect(saved.chatScope).toBe(chatScope);
			await check(expected);
		};
		expect((await successfulApiCall({ endpoint: 'i', parameters: {}, user: b })).chatScope).toBe('everyone');
		await check(200);
		expect((await api('heartlink/dm/status', { userId: a.id }, a)).status).toBe(403);
		expect((await api('chat/messages/create-to-user', { toUserId: b.id, text: 'unsigned' }, a)).status).toBe(409);
		expect((await api('heartlink/dm/request', {
			toUserId: b.id, text: 'before setup', deviceId: 'missing', clientMsgId: 'a'.repeat(22), signature: 'missing',
		}, a)).status).toBe(409);
		await scope('followers', 403);
		await successfulApiCall({ endpoint: 'following/create', parameters: { userId: b.id }, user: a });
		await check(200);
		await scope('following', 403);
		await scope('mutual', 403);
		await successfulApiCall({ endpoint: 'following/create', parameters: { userId: a.id }, user: b });
		await check(200);
		await scope('following', 200);
		await scope('none', 403);
		await scope('everyone', 200);
		await successfulApiCall({ endpoint: 'blocking/create', parameters: { userId: a.id }, user: b });
		await check(403);
		expect((await api('heartlink/dm/status', { userId: a.id }, b)).status).toBe(403);
		await successfulApiCall({ endpoint: 'blocking/delete', parameters: { userId: a.id }, user: b });
		await check(200);
		const readOnly = await role(root, {}, { chatAvailability: { priority: 0, useDefault: false, value: 'readonly' } });
		await successfulApiCall({ endpoint: 'admin/roles/assign', parameters: { roleId: readOnly.id, userId: a.id }, user: root });
		await check(403);
		expect((await api('heartlink/dm/status', { userId: a.id }, b)).status).toBe(403);
	});
});

describe('Camp chat rooms', () => {
	test('protects stored text and keeps timeline, reactions and search scoped to membership', async () => {
		const owner = await signup({ username: 'camp_room_owner' });
		const member = await signup({ username: 'camp_room_guest' });
		const room = await successfulApiCall({ endpoint: 'chat/rooms/create', parameters: { name: '营地テスト' }, user: owner });
		expect(room.protocolVersion).toBe(0);
		const roomId = room.id;
		const text = '营地のお知らせ 🌟 Hello';
		const message = await successfulApiCall({ endpoint: 'chat/messages/create-to-room', parameters: { toRoomId: roomId, text }, user: owner });
		expect(message.text).toBe(text);
		const db = await initTestDb(true);
		try {
			const stored = await db.getRepository(MiChatMessage).findOneByOrFail({ id: message.id });
			expect(stored.text).toMatch(/^hl-srv-v1:/);
			expect(stored.text).not.toContain(text);
		} finally {
			await db.destroy();
		}

		const search = { query: 'お知らせ 🌟 hello' };
		const reaction = { messageId: message.id, reaction: '🌟' };
		const checkDenied = async () => {
			expect((await api('chat/rooms/join', { roomId }, member)).status).toBe(403);
			expect((await api('chat/messages/room-timeline', { roomId }, member)).status).toBe(400);
			expect((await api('chat/messages/search', { ...search, roomId }, member)).status).toBe(400);
			expect(await successfulApiCall({ endpoint: 'chat/messages/search', parameters: search, user: member })).toEqual([]);
			expect((await api('chat/messages/react', reaction, member)).status).toBe(403);
		};
		await checkDenied();
		const invitation = { roomId, userId: member.id };
		await successfulApiCall({ endpoint: 'chat/rooms/invitations/create', parameters: invitation, user: owner });
		expect((await api('chat/rooms/invitations/create', invitation, owner)).status).toBe(409);
		await successfulApiCall({ endpoint: 'chat/rooms/join', parameters: { roomId }, user: member });
		expect((await api('chat/rooms/invitations/create', invitation, owner)).status).toBe(409);
		await successfulApiCall({ endpoint: 'chat/messages/react', parameters: reaction, user: member });
		const timeline = await successfulApiCall({ endpoint: 'chat/messages/room-timeline', parameters: { roomId }, user: member });
		expect(timeline).toMatchObject([{ id: message.id, text, reactions: [{ user: { id: member.id }, reaction: '🌟' }] }]);
		await successfulApiCall({ endpoint: 'chat/messages/unreact', parameters: reaction, user: member });
		for (const parameters of [search, { ...search, roomId }]) {
			const results = await successfulApiCall({ endpoint: 'chat/messages/search', parameters, user: member });
			expect(results).toMatchObject([{ id: message.id, text, reactions: [] }]);
		}
		await successfulApiCall({ endpoint: 'chat/rooms/leave', parameters: { roomId }, user: member });
		await checkDenied();
	});
});
