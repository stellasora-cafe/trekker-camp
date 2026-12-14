/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'],
	requireCredential: true,
	secure: true,
	kind: 'read:chat',
	limit: { duration: 60000, max: 120 },
	errors,
	res: {
		type: 'object', optional: false, nullable: false,
		properties: {
			refreshMetadata: { type: 'boolean' },
			items: {
				type: 'array', items: {
					type: 'object', properties: {
						userId: { type: 'string', format: 'misskey:id' },
						joinedEpoch: { type: 'integer' },
						epoch: { type: 'integer' },
					},
				},
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		roomId: { type: 'string', format: 'misskey:id' },
	},
	required: ['roomId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkRoomService) {
		super(meta, paramDef, async (ps, me) => service.pendingHistory(me.id, ps.roomId));
	}
}
