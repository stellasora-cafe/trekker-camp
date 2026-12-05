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
		max: 30,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			deviceId: { type: 'number', optional: false, nullable: false },
			oneTimePreKeyCount: { type: 'number', optional: false, nullable: false },
		},
	},

	errors: {
		invalidBundle: {
			message: 'The heart-chain public bundle is not usable.',
			code: 'INVALID_E2EE_BUNDLE',
			id: '6c1d0a4e-7b2f-4e1a-9c33-5f0a8d2b71e4',
		},
		badSignature: {
			message: 'The heart-chain public bundle signature does not match.',
			code: 'BAD_KEY_SIGNATURE',
			id: '8e2d4b16-5a93-4c70-b1f8-0d6a3e9c7b24',
		},
		replaceRequired: {
			message: 'Replacing a heart-chain identity requires explicit confirmation. History is not restored.',
			code: 'IDENTITY_REPLACE_REQUIRED',
			id: '1c5e8a70-6b34-4f19-8d2a-9e7b0c3f5a68',
		},
		linkUnavailable: {
			message: 'Linking another heart-chain device is not available until an existing device confirms it.',
			code: 'DEVICE_LINK_NOT_AVAILABLE',
			id: '4b7e1f93-8a26-4d5c-9e40-3f1c6a8b2d05',
		},
		tooManyPreKeys: {
			message: 'Too many heart-chain one-time prekeys are stored.',
			code: 'TOO_MANY_PREKEYS',
			id: '3f6a1d84-2c57-4e90-b8a3-1d4e7c0a6b95',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		registrationId: { type: 'integer', minimum: 1, maximum: 16383 },
		identityEd25519: { type: 'string', minLength: 1, maxLength: 64 },
		identityX25519: { type: 'string', minLength: 1, maxLength: 64 },
		identityX25519Sig: { type: 'string', minLength: 1, maxLength: 128 },
		signedPreKeyId: { type: 'integer', minimum: 1 },
		signedPreKey: { type: 'string', minLength: 1, maxLength: 64 },
		signedPreKeySig: { type: 'string', minLength: 1, maxLength: 128 },
		kyberPreKeyId: { type: 'integer', minimum: 1 },
		kyberPublic: { type: 'string', minLength: 1, maxLength: 4096 },
		kyberSig: { type: 'string', minLength: 1, maxLength: 128 },
		oneTimePreKeys: {
			type: 'array',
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
		deviceClass: { type: 'string', enum: ['companion', 'primary'] },
		deviceId: { type: 'integer', nullable: true, minimum: 1, maximum: 127 },
		replace: { type: 'boolean', default: false },
	},
	required: [
		'registrationId', 'identityEd25519', 'identityX25519', 'identityX25519Sig',
		'signedPreKeyId', 'signedPreKey', 'signedPreKeySig',
		'kyberPreKeyId', 'kyberPublic', 'kyberSig', 'oneTimePreKeys', 'deviceClass',
	],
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
				return await this.chatE2eeService.register(me.id, {
					...ps,
					deviceId: ps.deviceId ?? null,
					oneTimePreKeys: ps.oneTimePreKeys.map(key => ({ id: key.id, publicKey: key.publicKey })),
				});
			} catch (err) {
				if (err instanceof HeartChainProtocolError) throw mapError(err);
				throw err;
			}
		});
	}
}

function mapError(err: HeartChainProtocolError): ApiError {
	switch (err.code) {
		case 'bad-signature': return new ApiError(meta.errors.badSignature);
		case 'replace-required': return new ApiError(meta.errors.replaceRequired);
		case 'link-unavailable': return new ApiError(meta.errors.linkUnavailable);
		case 'too-many': return new ApiError(meta.errors.tooManyPreKeys);
		default: return new ApiError(meta.errors.invalidBundle);
	}
}
