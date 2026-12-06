/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { check, errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['users'], requireCredential: false, errors,
	limit: { duration: 60000, max: 60 }, res: { type: 'object', additionalProperties: true },
} as const;

export const paramDef = {
	type: 'object', properties: {
		userId: { type: 'string', minLength: 1, maxLength: 128 },
		deviceId: { type: 'string', minLength: 1, maxLength: 128 },
		expiresAt: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		signature: { type: 'string', minLength: 1, maxLength: 65536 },
		appealId: { type: 'string', minLength: 1, maxLength: 128 },
		blobId: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$' }, index: { type: 'integer', minimum: 0, maximum: 4294967294 },
		reportId: { type: 'string', maxLength: 128 }, requestId: { type: 'string', maxLength: 128 }, ciphertext: { type: 'string', maxLength: 349623 },
		after: { type: 'string', pattern: '^[0-9]{1,19}$' },
		convSeq: { type: 'string', pattern: '^[0-9]{1,19}$' },
		appealTicket: { type: 'string', minLength: 1, maxLength: 65536 },
	}, required: ['userId', 'deviceId', 'expiresAt', 'signature', 'appealId'], additionalProperties: false,
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAbuseService) {
		super(meta, paramDef, async (ps, me, token) => {
			check(!token, 'scope');
			const actor = await service.appealAccess('evidence', me?.id ?? null, ps);
			if (ps.ciphertext !== undefined) {
				check(ps.reportId && ps.requestId && ps.blobId && ps.index !== undefined);
				return service.uploadPart(actor, { reportId: ps.reportId, requestId: ps.requestId, appealId: ps.appealId, blobId: ps.blobId, index: ps.index, ciphertext: ps.ciphertext }, false);
			}
			return service.evidence(actor, ps.appealId, ps.convSeq, ps.blobId, ps.index, ps.after);
		});
	}
}
