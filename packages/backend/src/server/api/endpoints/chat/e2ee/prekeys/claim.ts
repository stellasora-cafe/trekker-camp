/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import ms from 'ms';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { GetterService } from '@/server/api/GetterService.js';
import { ChatService } from '@/core/ChatService.js';
import { ChatE2eeService } from '@/core/ChatE2eeService.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:chat',

	limit: {
		duration: ms('1hour'),
		max: 10,
	},

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			properties: {
				deviceId: { type: 'number', optional: false, nullable: false },
				oneTimePreKey: {
					type: 'object',
					optional: false, nullable: true,
					properties: {
						id: { type: 'number', optional: false, nullable: false },
						publicKey: { type: 'string', optional: false, nullable: false },
					},
				},
			},
		},
	},

	errors: {
		noSuchUser: {
			message: 'No such user.',
			code: 'NO_SUCH_USER',
			id: 'b4e2c8a1-7f63-4d18-9a05-3c6e1d8b0f47',
		},
		youHaveBeenBlocked: {
			message: 'You cannot claim heart-chain prekeys because you have been blocked by this user.',
			code: 'YOU_HAVE_BEEN_BLOCKED',
			id: '0c8e4a17-6d52-4b8f-9a31-2f7c5e1b8d64',
		},
		recipientCannotChat: {
			message: 'You cannot claim heart-chain prekeys for this user.',
			code: 'RECIPIENT_CANNOT_CHAT',
			id: 'a1d6e4c8-3b70-4f92-8c15-6e0a9d2b7f43',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		userId: { type: 'string', format: 'misskey:id' },
		deviceIds: {
			type: 'array',
			minItems: 1,
			maxItems: 8,
			items: { type: 'integer', minimum: 1, maximum: 127 },
		},
	},
	required: ['userId', 'deviceIds'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private getterService: GetterService,
		private chatService: ChatService,
		private chatE2eeService: ChatE2eeService,
	) {
		super(meta, paramDef, async (ps, me) => {
			await this.chatService.checkChatAvailability(me.id, 'write');
			if (ps.userId === me.id) throw new ApiError(meta.errors.recipientCannotChat);
			const toUser = await this.getterService.getUser(ps.userId).catch(err => {
				if (err.id === '15348ddd-432d-49c2-8a5a-8069753becff') throw new ApiError(meta.errors.noSuchUser);
				throw err;
			});
			try {
				await this.chatService.assertRecipientAcceptsChat(me.id, toUser);
			} catch (err) {
				if (err instanceof Error && err.message === 'blocked') throw new ApiError(meta.errors.youHaveBeenBlocked);
				if (err instanceof Error && err.message.startsWith('recipient is cannot chat')) throw new ApiError(meta.errors.recipientCannotChat);
				throw err;
			}
			return await this.chatE2eeService.claim(ps.userId, ps.deviceIds);
		});
	}
}
