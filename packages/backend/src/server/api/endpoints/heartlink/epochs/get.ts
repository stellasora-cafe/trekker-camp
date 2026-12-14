/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { epochResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: { type: 'object', properties: {
		currentEpoch: { type: 'integer' }, headHash: { type: 'string' }, accessRev: { type: 'integer' }, pendingRekey: { type: 'boolean' },
		rekey: { type: 'object', optional: true, properties: {
			floors: { type: 'array', items: { type: 'object', properties: { userId: { type: 'string' }, historyFloor: { type: 'integer' } } } },
			removals: { type: 'array', items: { type: 'object', properties: {
				record: { type: 'string' }, stampBody: { type: 'string' }, serverStamp: { type: 'string' },
			} } },
		} },
		items: { type: 'array', items: epochResponse }, hasMore: { type: 'boolean' }, cursor: { type: 'string' },
	} },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		cursor: { type: 'string', maxLength: 256 },
		convId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]{64}$' },
		fromEpoch: { type: 'integer', minimum: 1, maximum: 2147483647, default: 1 },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
	},
	required: ['convId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(dm: HeartlinkDmService) {
		super(meta, paramDef, async (ps, me, token) => {
			return dm.epochs(me.id, ps.convId, ps.fromEpoch, ps.limit, ps.cursor, token);
		});
	}
}
