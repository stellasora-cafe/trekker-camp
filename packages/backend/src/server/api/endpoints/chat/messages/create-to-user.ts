/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { ChatEntityService } from '@/core/entities/ChatEntityService.js';
import { isAgent } from '@/core/heartlink/agent-access.js';
import { encryptedParams } from '@/core/heartlink/api-schemas.js';
import { errors, check, encrypted } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: { type: 'object', ref: 'ChatMessageLiteFor1on1' },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		...encryptedParams,
		toUserId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['toUserId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(dm: HeartlinkDmService, chatEntity: ChatEntityService) {
		super(meta, paramDef, async (ps, me, token) => {
			encrypted(ps);
			check(!token || isAgent(token), 'denied');
			check(ps.wire && ps.expectedEpochHash);
			const input = { wire: ps.wire, expectedEpochHash: ps.expectedEpochHash, initialCommit: ps.initialCommit };
			const message = await dm.send(me.id, ps.toUserId, input, 'message', null, false, token ?? undefined);
			return chatEntity.packMessageLiteFor1on1(message);
		});
	}
}
