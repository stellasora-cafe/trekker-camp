/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { agentListResponse } from '@/core/heartlink/api-schemas.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['auth'], requireCredential: true, secure: true, errors,
	limit: { duration: 60000, max: 60 }, res: agentListResponse,
} as const;

export const paramDef = {
	type: 'object', properties: {

	}, required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAgentService) {
		super(meta, paramDef, async (ps, me) => service.list(me.id));
	}
}
