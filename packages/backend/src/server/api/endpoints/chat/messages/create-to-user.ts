/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import ms from 'ms';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { GetterService } from '@/server/api/GetterService.js';
import { ApiError } from '@/server/api/error.js';
import { ChatService } from '@/core/ChatService.js';
import { ChatE2eeService, HeartChainProtocolError } from '@/core/ChatE2eeService.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:chat',

	limit: {
		duration: ms('1hour'),
		max: 500,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		ref: 'ChatMessageLiteFor1on1',
	},

	errors: {
		recipientIsYourself: {
			message: 'You can not send a message to yourself.',
			code: 'RECIPIENT_IS_YOURSELF',
			id: '17e2ba79-e22a-4cbc-bf91-d327643f4a7e',
		},

		noSuchUser: {
			message: 'No such user.',
			code: 'NO_SUCH_USER',
			id: '11795c64-40ea-4198-b06e-3c873ed9039d',
		},

		noSuchFile: {
			message: 'No such file.',
			code: 'NO_SUCH_FILE',
			id: '4372b8e2-185d-4146-8749-2f68864a3e5f',
		},

		contentRequired: {
			message: 'Content required. You need to set text or fileId.',
			code: 'CONTENT_REQUIRED',
			id: '25587321-b0e6-449c-9239-f8925092942c',
		},

		plaintextNotAllowed: {
			message: 'One-to-one heart-chain messages must be ciphertext. The server does not accept plaintext.',
			code: 'PLAINTEXT_CHAT_NOT_ALLOWED',
			id: '5a9c3e27-4d18-4b6f-9a02-7c1e8d5b3f60',
		},

		invalidEnvelope: {
			message: 'The heart-chain envelope is not usable.',
			code: 'INVALID_E2EE_ENVELOPE',
			id: 'd4e8a1c6-9b32-4f57-8c10-6a2d5e7b9f03',
		},

		remoteRecipient: {
			message: 'Encrypted heart-chain messages are not delivered to remote accounts.',
			code: 'REMOTE_E2EE_RECIPIENT',
			id: '9a4e2c18-3d7b-4f65-8a21-0c6e5b9d4f73',
		},

		noDevice: {
			message: 'The heart-chain device for this message does not exist.',
			code: 'E2EE_DEVICE_NOT_FOUND',
			id: 'e6b1c4a8-2d70-4f93-9b15-7c3a8e0d6f42',
		},

		noOneTimePreKey: {
			message: 'The heart-chain signed prekey does not match the recipient device.',
			code: 'NO_ONE_TIME_PREKEY',
			id: '7d3a9c52-1e84-4b60-a9f3-6c2d8e5b0a17',
		},

		youHaveBeenBlocked: {
			message: 'You cannot send a message because you have been blocked by this user.',
			code: 'YOU_HAVE_BEEN_BLOCKED',
			id: 'c15a5199-7422-4968-941a-2a462c478f7d',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		text: { type: 'string', nullable: true, maxLength: 2000 },
		fileId: { type: 'string', format: 'misskey:id' },
		toUserId: { type: 'string', format: 'misskey:id' },
		e2ee: { type: 'object', additionalProperties: true },
	},
	required: ['toUserId'],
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

			// 一对一心链只收密文。附件仍是网盘明文，也不能走这条路径。
			if (ps.e2ee == null || ps.text != null || ps.fileId != null) {
				throw new ApiError(meta.errors.plaintextNotAllowed);
			}

			// Myself
			if (ps.toUserId === me.id) {
				throw new ApiError(meta.errors.recipientIsYourself);
			}

			const toUser = await this.getterService.getUser(ps.toUserId).catch(err => {
				if (err.id === '15348ddd-432d-49c2-8a5a-8069753becff') throw new ApiError(meta.errors.noSuchUser);
				throw err;
			});

			if (toUser.host != null) throw new ApiError(meta.errors.remoteRecipient);

			let envelope;
			try {
				envelope = await this.chatE2eeService.assertDeliverable(me.id, toUser.id, ps.e2ee);
			} catch (err) {
				if (err instanceof HeartChainProtocolError) {
					if (err.code === 'no-device') throw new ApiError(meta.errors.noDevice);
					if (err.code === 'no-prekey') throw new ApiError(meta.errors.noOneTimePreKey);
					throw new ApiError(meta.errors.invalidEnvelope);
				}
				throw err;
			}

			try {
				return await this.chatService.createMessageToUser(me, toUser, {
					e2ee: envelope,
				});
			} catch (err) {
				if (err instanceof Error && err.message === 'blocked') throw new ApiError(meta.errors.youHaveBeenBlocked);
				throw err;
			}
		});
	}
}
