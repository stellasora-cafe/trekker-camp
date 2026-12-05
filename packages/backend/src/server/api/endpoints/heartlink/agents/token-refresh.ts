/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['auth'], requireCredential: false, errors,
	limit: { duration: 60000, max: 60 }, res: { type: 'object', properties: { accessToken: { type: 'string' }, refreshHandle: { type: 'string' }, serial: { type: 'integer' }, expiresAt: { type: 'integer' } } },
} as const;

export const paramDef = {
	type: 'object', properties: {
		tokenBindingId: { type: 'string', minLength: 1, maxLength: 128 },
		refreshHandle: { type: 'string', minLength: 1, maxLength: 128 },
		agentProof: { type: 'string', minLength: 1, maxLength: 65536 },
	}, required: ['tokenBindingId', 'refreshHandle', 'agentProof'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAgentService) {
		super(meta, paramDef, async (ps) => service.refresh(ps.tokenBindingId, ps.refreshHandle, ps.agentProof));
	}
}
