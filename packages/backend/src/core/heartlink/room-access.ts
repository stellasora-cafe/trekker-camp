/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { EntityManager } from 'typeorm';
import { HeartlinkConversation, MiChatRoom, MiChatRoomMembership } from '@/models/_.js';
import { check } from './protocol.js';

// All legacy room messages precede the first encrypted epoch.
export const visibleRoomMessage = `EXISTS (
	SELECT 1 FROM chat_room room
	LEFT JOIN chat_room_membership membership ON membership."roomId" = room.id AND membership."userId" = :viewer
	WHERE room.id = message."toRoomId" AND room."terminatedAt" IS NULL AND
	(room."ownerId" = :viewer OR membership."historyFloor" <= CASE WHEN message."encryptionVersion" = 0 THEN 1 ELSE message.epoch END)
)`;

export async function accessFloor(tx: EntityManager, actor: string, conv: HeartlinkConversation, write = false) {
	if (!conv.roomId) {
		check(conv.userA === actor || conv.userB === actor, 'denied');
		return 1;
	}
	const room = await tx.findOneBy(MiChatRoom, { id: conv.roomId });
	check(room && !room.terminatedAt && (!write || !room.isArchived), 'denied');
	if (room.ownerId === actor) return 1;
	const member = await tx.findOneBy(MiChatRoomMembership, { roomId: room.id, userId: actor });
	check(member, 'denied');
	return member.historyFloor;
}
