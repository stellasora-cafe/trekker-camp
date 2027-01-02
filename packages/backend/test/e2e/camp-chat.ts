/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { api, connectStream, createAppToken, initTestDb, signup, successfulApiCall, uploadFile, waitFire } from '../utils.js';
import { MiChatMessage } from '@/models/_.js';

describe('Misskey chat', () => {
	test('sends a DM and a reply directly, with normal privacy settings, history and attachments', async () => {
		await signup({ username: 'root' });
		const alice = await signup({ username: 'camp_dm_a' });
		const bob = await signup({ username: 'camp_dm_b' });
		expect((await successfulApiCall({ endpoint: 'i', parameters: {}, user: bob })).chatScope).toBe('mutual');
		await successfulApiCall({ endpoint: 'i/update', parameters: { chatScope: 'everyone' }, user: bob });
		const text = 'Hello 🌟';
		const received = await waitFire(bob, 'chatUser', async () => {
			const sent = await successfulApiCall({ endpoint: 'chat/messages/create-to-user', parameters: { toUserId: bob.id, text }, user: alice });
			expect(sent.text).toBe(text);
		}, event => event.type === 'message' && event.body.text === text, { otherId: alice.id });
		expect(received).toBe(true);
		const history = await successfulApiCall({ endpoint: 'chat/history', parameters: {}, user: bob });
		expect(history).toMatchObject([{ fromUserId: alice.id, text }]);
		const file = await uploadFile(bob);
		if (!file.body) throw new Error('File upload failed');
		const reply = await successfulApiCall({ endpoint: 'chat/messages/create-to-user', parameters: { toUserId: alice.id, fileId: file.body.id }, user: bob });
		expect(reply.file?.id).toBe(file.body.id);
		const messages = await successfulApiCall({ endpoint: 'chat/messages/user-timeline', parameters: { userId: bob.id }, user: alice });
		expect(messages).toMatchObject([{ id: reply.id, text: null }, { text }]);
		await successfulApiCall({ endpoint: 'chat/messages/delete', parameters: { messageId: reply.id }, user: bob });
		expect(await successfulApiCall({ endpoint: 'chat/messages/user-timeline', parameters: { userId: bob.id }, user: alice })).toMatchObject([{ text }]);
		expect((await api('chat/messages/create-to-user', { toUserId: bob.id }, alice)).status).toBe(400);
	});

	test('stores normal room messages and scopes timelines, reactions and searches to members', async () => {
		const owner = await signup({ username: 'camp_room_owner' });
		const member = await signup({ username: 'camp_room_guest' });
		const room = await successfulApiCall({ endpoint: 'chat/rooms/create', parameters: { name: '营地テスト' }, user: owner });
		const roomId = room.id;
		const text = '营地のお知らせ 🌟 Hello';
		const message = await successfulApiCall({ endpoint: 'chat/messages/create-to-room', parameters: { toRoomId: roomId, text }, user: owner });
		expect(message.text).toBe(text);
		const db = await initTestDb(true);
		try {
			const stored = await db.getRepository(MiChatMessage).findOneByOrFail({ id: message.id });
			expect(stored.text).toBe(text);
		} finally {
			await db.destroy();
		}

		const search = { query: 'お知らせ 🌟 hello' };
		const reaction = { messageId: message.id, reaction: '🌟' };
		const checkDenied = async () => {
			expect((await api('chat/messages/room-timeline', { roomId }, member)).status).toBe(400);
			expect((await api('chat/messages/search', { ...search, roomId }, member)).status).toBe(400);
			expect(await successfulApiCall({ endpoint: 'chat/messages/search', parameters: search, user: member })).toEqual([]);
			expect((await api('chat/messages/react', reaction, member)).status).toBe(400);
		};
		await checkDenied();
		const invitation = { roomId, userId: member.id };
		await successfulApiCall({ endpoint: 'chat/rooms/invitations/create', parameters: invitation, user: owner });
		await successfulApiCall({ endpoint: 'chat/rooms/join', parameters: { roomId }, user: member });

		await successfulApiCall({ endpoint: 'chat/messages/react', parameters: reaction, user: member });
		const timeline = await successfulApiCall({ endpoint: 'chat/messages/room-timeline', parameters: { roomId }, user: member });
		expect(timeline).toMatchObject([{ id: message.id, text, reactions: [{ user: { id: member.id }, reaction: '🌟' }] }]);
		await successfulApiCall({ endpoint: 'chat/messages/unreact', parameters: reaction, user: member });
		for (const parameters of [search, { ...search, roomId }]) {
			const results = await successfulApiCall({ endpoint: 'chat/messages/search', parameters, user: member });
			expect(results).toMatchObject([{ id: message.id, text, reactions: [] }]);
		}

		// A main stream with read:account alone must not receive message content.
		const limited = { token: await createAppToken(member, ['read:account']) };
		const appMessages: string[] = [];
		const appStream = await connectStream(limited, 'main', event => {
			if (event.type === 'newChatMessage') appMessages.push(event.body.id);
		});
		const unread: string[] = [];
		const stream = await connectStream(member, 'main', event => {
			if (event.type === 'newChatMessage') unread.push(event.body.id);
		});
		try {
			const next = await successfulApiCall({ endpoint: 'chat/messages/create-to-room', parameters: { toRoomId: roomId, text: 'Unread' }, user: owner });
			await expect.poll(() => unread, { timeout: 6000 }).toContain(next.id);
			expect(appMessages).toEqual([]);
		} finally {
			stream.close();
			appStream.close();
		}
		await successfulApiCall({ endpoint: 'chat/rooms/leave', parameters: { roomId }, user: member });
		await checkDenied();
	});
});
