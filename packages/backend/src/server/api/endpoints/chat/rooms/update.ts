/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { commitParams } from '@/core/heartlink/api-schemas.js';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { check } from '@/core/heartlink/protocol.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import { ChatService } from '@/core/ChatService.js';
import { ApiError } from '@/server/api/error.js';
import { ChatEntityService } from '@/core/entities/ChatEntityService.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	kind: 'write:chat',

	res: {
		type: 'object',
		optional: false, nullable: false,
		ref: 'ChatRoom',
	},

	errors: {
		noSuchRoom: {
			message: 'No such room.',
			code: 'NO_SUCH_ROOM',
			id: 'fcdb0f92-bda6-47f9-bd05-343e0e020932',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		initialCommit: commitParams,
		metadataCiphertext: { type: 'string', minLength: 1, maxLength: 65536 },
		metadataRecord: { type: 'string', minLength: 1, maxLength: 65536 },
		historyVisibleToNewMembers: { type: 'boolean' },
		policyRecord: { type: 'string', minLength: 1, maxLength: 65536 },
		roomId: { type: 'string', format: 'misskey:id' },
		name: { type: 'string', maxLength: 256 },
		description: { type: 'string', maxLength: 1024 },
	},
	required: ['roomId'],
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

			const room = await this.chatService.findMyRoomById(me.id, ps.roomId);
			if (room == null) {
				throw new ApiError(meta.errors.noSuchRoom);
			}

			if (ps.initialCommit) {
				check(!token && ps.metadataCiphertext && ps.metadataRecord && ps.name === undefined && ps.description === undefined, 'denied');
				const updated = await this.rooms.upgrade(me.id, { ...ps, initialCommit: ps.initialCommit, metadataCiphertext: ps.metadataCiphertext, metadataRecord: ps.metadataRecord });
				return this.chatEntityService.packRoom(updated, me);
			}
			if (room.protocolVersion === 1) {
				check(!token && ps.name === undefined && ps.description === undefined, 'denied');
				return this.chatEntityService.packRoom(await this.rooms.update(me.id, ps), me);
			}
			const updated = await this.chatService.updateRoom(room, {
				name: ps.name,
				description: ps.description,
			});

			return this.chatEntityService.packRoom(updated, me);
		});
	}
}
