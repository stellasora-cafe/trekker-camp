/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { api, initTestDb, signup, successfulApiCall } from '../utils.js';
import { MiChatMessage } from '@/models/_.js';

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
