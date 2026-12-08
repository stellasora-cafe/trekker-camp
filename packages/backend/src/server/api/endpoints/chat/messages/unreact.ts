/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ChatService } from '@/core/ChatService.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { controlReceipt, encryptedParams } from '@/core/heartlink/api-schemas.js';
import { errors, check, encrypted } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 },
	res: { ...controlReceipt, optional: true },
	errors,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		...encryptedParams,
		messageId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['messageId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(dm: HeartlinkDmService, chat: ChatService) {
		super(meta, paramDef, async (ps, me, token) => {
			if (ps.encryptionVersion !== 1 && !ps.wire && ps.reaction) {
				const target = await chat.findMessageById(ps.messageId);
				if (target != null && target.toRoomId != null && target.encryptionVersion === 0) {
					await chat.unreactToRoomMessage(me, target, ps.reaction);
					return;
				}
			}
			encrypted(ps);
			check(!token, 'denied');
			check(ps.wire && ps.expectedEpochHash);
			const input = { wire: ps.wire, expectedEpochHash: ps.expectedEpochHash, initialCommit: ps.initialCommit };
			const message = await dm.control(me.id, ps.messageId, input, 'unreact');
			return { id: message.id, convId: message.convId!, convSeq: message.convSeq!, stampBody: message.stampBody!, serverStamp: message.serverStamp! };
		});
	}
}
