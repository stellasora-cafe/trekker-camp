/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { check, errors } from '@/core/heartlink/protocol.js';
import { Endpoint } from '@/server/api/endpoint-base.js';

export const meta = {
	tags: ['admin'], requireCredential: true, requireModerator: true, kind: 'read:admin:abuse-user-reports', errors,
	res: { type: 'array', items: { type: 'object', properties: { reportId: { type: 'string' }, appealId: { type: 'string' },
		state: { type: 'string' }, version: { type: 'integer' }, deadlineAt: { type: 'string', nullable: true } } } },
} as const;

export const paramDef = { type: 'object', properties: {
	untilId: { type: 'string', maxLength: 128 }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
}, required: [] } as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAbuseService) {
		super(meta, paramDef, async (ps, me, token) => {
			check(!token, 'scope');
			return service.assigned(me.id, ps.limit, ps.untilId);
		});
	}
}
