/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { check } from '@/core/heartlink/protocol.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import { ChatService } from '@/core/ChatService.js';
import { ApiError } from '@/server/api/error.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	kind: 'write:chat',
	res: { type: 'object', nullable: true, properties: { record: { type: 'string' }, stamp: { type: 'string' } } },

	errors: {
		noSuchRoom: {
			message: 'No such room.',
			code: 'NO_SUCH_ROOM',
			id: 'd4e3753d-97bf-4a19-ab8e-21080fbc0f4b',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		authority: { type: 'string', enum: ['owner', 'moderation'] },
		record: { type: 'string', minLength: 1, maxLength: 65536 },
		expectedParent: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		expectedRev: { type: 'integer', minimum: 1, maximum: 4294967295 },
		opId: { type: 'string', minLength: 1, maxLength: 128 },
		roomId: { type: 'string', format: 'misskey:id' },
	},
	required: ['roomId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private rooms: HeartlinkRoomService,
		private chatService: ChatService,
	) {
		super(meta, paramDef, async (ps, me, token) => {
			await this.chatService.checkChatAvailability(me.id, 'write');

			const room = await this.chatService.findRoomById(ps.roomId);
			if (room == null) {
				throw new ApiError(meta.errors.noSuchRoom);
			}

			if (!await this.chatService.hasPermissionToDeleteRoom(me.id, room)) {
				throw new ApiError(meta.errors.noSuchRoom);
			}

			if (room.protocolVersion === 1) {
				check(!token && ps.authority && ps.expectedParent && ps.expectedRev && ps.opId, 'denied');
				return this.rooms.terminate(me.id, { ...ps, authority: ps.authority, expectedParent: ps.expectedParent, expectedRev: ps.expectedRev, opId: ps.opId });
			}
			await this.chatService.deleteRoom(room, me);
			return null;
		});
	}
}
