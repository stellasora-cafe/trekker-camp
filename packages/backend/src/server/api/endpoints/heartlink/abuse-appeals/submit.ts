/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { submissionResponse } from '@/core/heartlink/api-schemas.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { check, errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['users'], requireCredential: false, errors,
	limit: { duration: 60000, max: 60 }, res: submissionResponse,
} as const;

export const paramDef = {
	type: 'object', additionalProperties: false, properties: {
		i: { type: 'string', nullable: true },
		userId: { type: 'string', minLength: 1, maxLength: 128 },
		deviceId: { type: 'string', minLength: 1, maxLength: 128 },
		expiresAt: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		signature: { type: 'string', minLength: 1, maxLength: 65536 },
		appealId: { type: 'string', minLength: 1, maxLength: 128 },
		reportId: { type: 'string', minLength: 1, maxLength: 128 },
		caseKeyId: { type: 'string', minLength: 1, maxLength: 128 },
		requestId: { type: 'string', minLength: 1, maxLength: 128 },
		chatEvidence: { type: 'string', minLength: 1, maxLength: 2796203 },
		convId: { type: 'string', minLength: 1, maxLength: 128 },
		expectedVersion: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		round: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		submissionSignature: { type: 'string', minLength: 1, maxLength: 65536 },
		appealTicket: { type: 'string', minLength: 1, maxLength: 65536 },
	}, required: ['userId', 'deviceId', 'expiresAt', 'signature', 'appealId', 'reportId', 'caseKeyId', 'requestId', 'chatEvidence', 'convId', 'expectedVersion', 'round', 'submissionSignature'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAbuseService) {
		super(meta, paramDef, async (ps, me, token) => {
			check(!token, 'scope');
			const actor = await service.appealAccess('submit', me?.id ?? null, ps);
			return service.submit(actor, { ...ps, signature: ps.submissionSignature }, false);
		});
	}
}
