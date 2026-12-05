/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { caseTimelineResponse } from '@/core/heartlink/api-schemas.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { check, errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['admin'], requireCredential: true, requireModerator: true, kind: 'write:admin:resolve-abuse-user-report', errors,
	limit: { duration: 60000, max: 60 }, res: { anyOf: [caseTimelineResponse, { type: 'object', properties: { ciphertext: { type: 'string' }, blobId: { type: 'string', optional: true }, index: { type: 'integer', optional: true }, manifest: { type: 'string', optional: true } } }] },
} as const;

export const paramDef = {
	type: 'object', properties: {
		reportId: { type: 'string', minLength: 1, maxLength: 128 }, evidenceId: { type: 'string', maxLength: 128 }, blobId: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$' }, index: { type: 'integer', minimum: 0, maximum: 99 },
	}, required: ['reportId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAbuseService) {
		super(meta, paramDef, async (ps, me, token) => {
			check(!token, 'scope');
			if (ps.evidenceId !== undefined) {
				check(ps.blobId && ps.index !== undefined);
				return service.casePart(me.id, ps.reportId, ps.evidenceId, ps.blobId, ps.index);
			}
			return service.timeline(me.id, ps.reportId);
		});
	}
}
