/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { check } from '@/core/heartlink/protocol.js';
import { commitParams, epochResponse } from '@/core/heartlink/api-schemas.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import { ChatService } from '@/core/ChatService.js';
import { ApiError } from '@/server/api/error.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	kind: 'write:chat',
	res: { ...epochResponse, nullable: true },

	errors: {
		noSuchRoom: {
			message: 'No such room.',
			code: 'NO_SUCH_ROOM',
			id: '84416476-5ce8-4a2c-b568-9569f1b10733',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		inviteId: { type: 'string', minLength: 1, maxLength: 128 },
		record: { type: 'string', minLength: 1, maxLength: 65536 },
		epochCommit: commitParams,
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
			if (room?.protocolVersion === 1) {
				check(!token && ps.inviteId && ps.record && ps.epochCommit, 'denied');
				return this.rooms.join(me.id, { roomId: ps.roomId, inviteId: ps.inviteId, record: ps.record, epochCommit: ps.epochCommit });
			}
			await this.chatService.joinToRoom(me.id, ps.roomId);
			return null;
		});
	}
}
