/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['auth'], requireCredential: true, secure: true, errors,
	limit: { duration: 60000, max: 60 }, res: { type: 'object', properties: { scope: { type: 'string' }, securityRev: { type: 'integer' }, delegationId: { type: 'string' }, serial: { type: 'integer' }, expiresAt: { type: 'integer' }, refreshHandle: { type: 'string' } } },
} as const;

export const paramDef = {
	type: 'object', properties: {
		delegationId: { type: 'string', minLength: 1, maxLength: 128 },
		opId: { type: 'string', minLength: 1, maxLength: 128 },
		expectedDirectoryRev: { type: 'integer', minimum: 0, maximum: 2147483647 },
		expectedSecurityRev: { type: 'integer', minimum: 0, maximum: 2147483647 },
		deviceId: { type: 'string', minLength: 1, maxLength: 128 },
		signature: { type: 'string', minLength: 1, maxLength: 65536 },
		directorySignature: { type: 'string', minLength: 1, maxLength: 65536 },
		delegCert: { type: 'string', minLength: 1, maxLength: 65536 },
		envelopes: { type: 'array', maxItems: 64, items: { type: 'object', properties: { convId: { type: 'string', minLength: 1, maxLength: 128 }, epoch: { type: 'integer', minimum: 0, maximum: 2147483647 }, envelope: { type: 'string', minLength: 1, maxLength: 65536 } }, required: ['convId', 'epoch', 'envelope'] } },
		peers: { type: 'array', maxItems: 256, items: { type: 'object', properties: { userId: { type: 'string', minLength: 1, maxLength: 128 }, salt: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['userId', 'salt'] } },
		agentProof: { type: 'string', minLength: 1, maxLength: 65536 },
	}, required: ['delegationId', 'opId', 'expectedDirectoryRev', 'expectedSecurityRev', 'deviceId', 'signature', 'directorySignature', 'delegCert', 'agentProof'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkAgentService) {
		super(meta, paramDef, async (ps, me) => service.change(me.id, ps, false));
	}
}
