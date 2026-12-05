/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { envelopeResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: { type: 'object', properties: {
		items: { type: 'array', items: envelopeResponse }, hasMore: { type: 'boolean' }, cursor: { type: 'string' },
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
			return dm.envelopes(me.id, ps.convId, ps.fromEpoch, ps.limit, ps.cursor, token);
		});
	}
}
