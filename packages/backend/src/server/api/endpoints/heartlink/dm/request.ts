/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { ChatEntityService } from '@/core/entities/ChatEntityService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 30 },
	errors,
	res: { type: 'object', ref: 'ChatMessageLiteFor1on1' },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		toUserId: { type: 'string', format: 'misskey:id' },
		deviceId: { type: 'string', minLength: 1, maxLength: 128 },
		clientMsgId: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$' },
		signature: { type: 'string', minLength: 1, maxLength: 8192 },
		text: { type: 'string', maxLength: 3036, description: 'At most 3036 bytes in UTF-8.' },
		fileId: { type: 'string', format: 'misskey:id' },
	},
	required: ['toUserId', 'deviceId', 'clientMsgId', 'signature'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(dm: HeartlinkDmService, entity: ChatEntityService) {
		super(meta, paramDef, async (ps, me) => entity.packMessageLiteFor1on1(await dm.sendRequest(me.id, ps)));
	}
}
