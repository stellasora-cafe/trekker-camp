/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import ms from 'ms';
import { Endpoint } from '@/server/api/endpoint-base.js';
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
		max: 60,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			oneTimePreKeyCount: { type: 'number', optional: false, nullable: false },
		},
	},

	errors: {
		noDevice: {
			message: 'This account has no heart-chain device.',
			code: 'E2EE_DEVICE_NOT_FOUND',
			id: '2f8b6d41-0c9e-4a77-b3d5-18e6a4c0f952',
		},
		invalidPreKeys: {
			message: 'The heart-chain one-time prekeys are not usable.',
			code: 'INVALID_E2EE_BUNDLE',
			id: 'b7c2e5a1-4d83-4f60-9a17-6e0c3b8d5f24',
		},
		tooManyPreKeys: {
			message: 'Too many heart-chain one-time prekeys are stored.',
			code: 'TOO_MANY_PREKEYS',
			id: 'c1a4e8d2-7b56-4c09-8f31-2d5a6e9b0c47',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		oneTimePreKeys: {
			type: 'array',
			minItems: 1,
			maxItems: 100,
			items: {
				type: 'object',
				properties: {
					id: { type: 'integer', minimum: 1 },
					publicKey: { type: 'string', minLength: 1, maxLength: 64 },
				},
				required: ['id', 'publicKey'],
			},
		},
	},
	required: ['oneTimePreKeys'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private chatService: ChatService,
		private chatE2eeService: ChatE2eeService,
	) {
		super(meta, paramDef, async (ps, me) => {
			await this.chatService.checkChatAvailability(me.id, 'write');
			try {
				return await this.chatE2eeService.addPreKeys(me.id, ps.oneTimePreKeys);
			} catch (err) {
				if (err instanceof HeartChainProtocolError) {
					if (err.code === 'no-device') throw new ApiError(meta.errors.noDevice);
					if (err.code === 'too-many') throw new ApiError(meta.errors.tooManyPreKeys);
					throw new ApiError(meta.errors.invalidPreKeys);
				}
				throw err;
			}
		});
	}
}
