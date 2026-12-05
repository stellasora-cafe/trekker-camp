/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { caseStateResponse } from '@/core/heartlink/api-schemas.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { check, errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['admin'], requireCredential: true, requireModerator: true, kind: 'write:admin:resolve-abuse-user-report', errors,
	limit: { duration: 60000, max: 60 }, res: caseStateResponse,
} as const;

export const paramDef = {
	type: 'object', properties: {
		reportId: { type: 'string', minLength: 1, maxLength: 128 },
		appealId: { type: 'string', minLength: 1, maxLength: 128 },
		expectedVersion: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
		requestId: { type: 'string', minLength: 1, maxLength: 128 },
		outcome: { type: 'string', enum: ['upheld', 'overturned', 'modified'] },
		decision: { type: 'string', maxLength: 8192 },
	}, required: ['reportId', 'appealId', 'expectedVersion', 'requestId', 'outcome', 'decision'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAbuseService) {
		super(meta, paramDef, async (ps, me, token) => {
			check(!token, 'scope');
			return service.moderate(me.id, 'resolve', ps);
		});
	}
}
