/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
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
	constructor(dm: HeartlinkDmService, entity: ChatEntityService) {
		super(meta, paramDef, async (ps, me, token) => {
			encrypted(ps);
			check(!token, 'denied');
			check(ps.wire && ps.expectedEpochHash && !ps.initialCommit);
			const message = await dm.send(me.id, ps.toRoomId, { wire: ps.wire, expectedEpochHash: ps.expectedEpochHash }, 'message', null, true);
			return entity.packMessageLiteForRoom(message);
		});
	}
}
