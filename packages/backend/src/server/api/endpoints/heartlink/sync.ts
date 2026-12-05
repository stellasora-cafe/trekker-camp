/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { syncResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: syncResponse,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		convId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]{64}$' },
		cursor: { type: 'string', minLength: 1, maxLength: 4096 },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(dm: HeartlinkDmService) {
		super(meta, paramDef, async (ps, me, token) => {
			return dm.sync(me.id, ps.convId, ps.cursor, ps.limit, token);
		});
	}
}
