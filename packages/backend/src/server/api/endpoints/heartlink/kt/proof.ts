/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkKtService } from '@/core/heartlink/HeartlinkKtService.js';
import { ktResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 120 }, errors, res: ktResponse,
} as const;

export const paramDef = {
	type: 'object', properties: {
		userId: { type: 'string', minLength: 1, maxLength: 128 },
		convId: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		oldTreeSize: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
	}, required: ['userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(kt: HeartlinkKtService) {
		super(meta, paramDef, (ps, me) => kt.get(ps.userId, me.id, ps.convId, ps.oldTreeSize));
	}
}
