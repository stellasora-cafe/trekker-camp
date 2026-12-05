/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { check } from '@/core/heartlink/protocol.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { epochResponse, commitParams } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: epochResponse,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		...commitParams.properties,
		roomId: { type: 'string', format: 'misskey:id' },
		toUserId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['expectedParent', 'expectedAccessRev', 'commit', 'envelopes', 'opId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(dm: HeartlinkDmService, rooms: HeartlinkRoomService) {
		super(meta, paramDef, async (ps, me) => {
			check(Boolean(ps.roomId) !== Boolean(ps.toUserId));
			if (ps.roomId) return rooms.rekey(me.id, ps.roomId, ps);
			check(ps.toUserId);
			return dm.commit(me.id, ps.toUserId, ps);
		});
	}
}
