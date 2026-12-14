/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';
import { directoryResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: directoryResponse,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		userId: { type: 'string', minLength: 1, maxLength: 128 },
		convId: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		oldTreeSize: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		afterRevision: { type: 'integer', minimum: 0, maximum: 2147483647 },
		signerId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(identity: HeartlinkIdentityService) {
		super(meta, paramDef, async (ps, me) => {
			return identity.directory(ps.userId, ps.afterRevision, me.id, ps.convId, ps.oldTreeSize, ps.signerId);
		});
	}
}
