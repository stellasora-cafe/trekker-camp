/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { DriveFilesRepository } from '@/models/_.js';
import { ChatService } from '@/core/ChatService.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { ChatEntityService } from '@/core/entities/ChatEntityService.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { encryptedParams } from '@/core/heartlink/api-schemas.js';
import { errors, check, encrypted } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: { type: 'object', ref: 'ChatMessageLiteForRoom' },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		...encryptedParams,
		toRoomId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['toRoomId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		dm: HeartlinkDmService,
		entity: ChatEntityService,
		chat: ChatService,
		@Inject(DI.driveFilesRepository)
		driveFilesRepository: DriveFilesRepository,
	) {
		super(meta, paramDef, async (ps, me, token) => {
			if (ps.encryptionVersion !== 1 && !ps.wire) {
				const room = await chat.findRoomById(ps.toRoomId);
				if (room != null && room.protocolVersion === 0) {
					const file = ps.fileId
						? await driveFilesRepository.findOneBy({ id: ps.fileId, userId: me.id })
						: null;
					if (ps.fileId && !file) {
						check(false, 'denied');
					}
					const message = await chat.createMessageToRoom(me, room, {
						text: ps.text ?? null,
						file,
					});
					return entity.packMessageLiteForRoom(message);
				}
			}
			encrypted(ps);
			check(!token, 'denied');
			check(ps.wire && ps.expectedEpochHash && !ps.initialCommit);
			const message = await dm.send(me.id, ps.toRoomId, { wire: ps.wire, expectedEpochHash: ps.expectedEpochHash }, 'message', null, true);
			return entity.packMessageLiteForRoom(message);
		});
	}
}
