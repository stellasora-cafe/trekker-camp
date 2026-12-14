/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkVaultService } from '@/core/heartlink/HeartlinkVaultService.js';
import { ticketResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: ticketResponse,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		clientHello: { type: 'string', minLength: 1, maxLength: 1024 },
		nodeId: { type: 'string', enum: ['vps', 'cf', 'vercel'] },
		op: { type: 'string', enum: ['register', 'replace', 'activate', 'destroy', 'eval', 'confirm', 'status', 'manifest-head'] },
	},
	required: ['nodeId', 'op'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(vault: HeartlinkVaultService) {
		super(meta, paramDef, async (ps, me) => {
			return vault.ticket(me.id, ps.op, ps.nodeId, ps.clientHello);
		});
	}
}
