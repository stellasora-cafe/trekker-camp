/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { check, errors } from '@/core/heartlink/protocol.js';
import { envelopeResponse } from '@/core/heartlink/api-schemas.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 }, errors,
	res: envelopeResponse,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		convId: { type: 'string', minLength: 1, maxLength: 128 }, delegationId: { type: 'string', minLength: 1, maxLength: 128 }, expectedSerial: { type: 'integer', minimum: 0, maximum: 2147483647 }, deviceId: { type: 'string', minLength: 1, maxLength: 128 }, signature: { type: 'string', minLength: 1, maxLength: 65536 },
		roomId: { type: 'string', minLength: 1, maxLength: 128 },
		userId: { type: 'string', minLength: 1, maxLength: 128 },
		epoch: { type: 'integer', minimum: 1, maximum: 4294967295 },
		grantId: { type: 'string', minLength: 1, maxLength: 128 },
		joinReceiptHash: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		envelope: { type: 'string', minLength: 1, maxLength: 65536 },
		record: { type: 'string', minLength: 1, maxLength: 65536 },
	},
	required: ['epoch', 'envelope'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkRoomService, agents: HeartlinkAgentService) {
		super(meta, paramDef, async (ps, me) => {
			if (ps.delegationId) {
				check(ps.convId && ps.expectedSerial && ps.deviceId && ps.signature);
				return agents.grant(me.id, { ...ps, convId: ps.convId, expectedSerial: ps.expectedSerial, deviceId: ps.deviceId, signature: ps.signature, delegationId: ps.delegationId });
			}
			check(ps.roomId && ps.userId && ps.grantId && ps.joinReceiptHash && ps.record);
			return service.grant(me.id, { ...ps, roomId: ps.roomId, userId: ps.userId, grantId: ps.grantId, joinReceiptHash: ps.joinReceiptHash, record: ps.record });
		});
	}
}
