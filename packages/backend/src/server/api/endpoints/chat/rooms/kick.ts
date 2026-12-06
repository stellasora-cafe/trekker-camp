/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { errors } from '@/core/heartlink/protocol.js';
import { commitParams } from '@/core/heartlink/api-schemas.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 }, errors,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		roomId: { type: 'string', minLength: 1, maxLength: 128 },
		userId: { type: 'string', minLength: 1, maxLength: 128 },
		opId: { type: 'string', minLength: 1, maxLength: 128 },
		record: { type: 'string', minLength: 1, maxLength: 65536 },
		epochCommit: commitParams,
	},
	required: ['roomId', 'userId', 'opId', 'record'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkRoomService) {
		super(meta, paramDef, async (ps, me) => service.remove(me.id, ps, true));
	}
}
