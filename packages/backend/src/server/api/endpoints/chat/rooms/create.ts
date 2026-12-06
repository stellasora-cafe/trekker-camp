/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import ms from 'ms';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { check } from '@/core/heartlink/protocol.js';
import { commitParams } from '@/core/heartlink/api-schemas.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '@/server/api/error.js';
import { ChatService } from '@/core/ChatService.js';
import { ChatEntityService } from '@/core/entities/ChatEntityService.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:chat',

	limit: {
		duration: ms('1day'),
		max: 10,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		ref: 'ChatRoom',
	},

	errors: {
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		roomId: { type: 'string', minLength: 1, maxLength: 128 },
		reservation: { type: 'string', minLength: 1, maxLength: 65536 },
		initialCommit: commitParams,
		metadataCiphertext: { type: 'string', minLength: 1, maxLength: 65536 },
		metadataRecord: { type: 'string', minLength: 1, maxLength: 65536 },
		historyVisibleToNewMembers: { type: 'boolean' },
		name: { type: 'string', maxLength: 256 },
		description: { type: 'string', maxLength: 1024 },
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private rooms: HeartlinkRoomService,
		private chatService: ChatService,
		private chatEntityService: ChatEntityService,
	) {
		super(meta, paramDef, async (ps, me, token) => {
			await this.chatService.checkChatAvailability(me.id, 'write');

			if (ps.roomId || ps.initialCommit) {
				check(!token && ps.roomId && ps.reservation && ps.initialCommit && ps.metadataCiphertext && ps.metadataRecord && ps.name === undefined && ps.description === undefined);
				const room = await this.rooms.create(me.id, { ...ps, roomId: ps.roomId, reservation: ps.reservation, initialCommit: ps.initialCommit,
					metadataCiphertext: ps.metadataCiphertext, metadataRecord: ps.metadataRecord });
				return this.chatEntityService.packRoom(room, me);
			}
			check(ps.name !== undefined);
			const room = await this.chatService.createRoom(me, {
				name: ps.name,
				description: ps.description ?? '',
			});
			return await this.chatEntityService.packRoom(room);
		});
	}
}
