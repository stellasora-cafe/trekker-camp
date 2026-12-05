/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import ms from 'ms';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ChatService } from '@/core/ChatService.js';
import { ChatE2eeService } from '@/core/ChatE2eeService.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	kind: 'read:chat',

	limit: {
		duration: ms('1hour'),
		max: 300,
	},

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			properties: {
				userId: { type: 'string', optional: false, nullable: false },
				deviceId: { type: 'number', optional: false, nullable: false },
				registrationId: { type: 'number', optional: false, nullable: false },
				identityEd25519: { type: 'string', optional: false, nullable: false },
				identityX25519: { type: 'string', optional: false, nullable: false },
				identityX25519Sig: { type: 'string', optional: false, nullable: false },
				signedPreKeyId: { type: 'number', optional: false, nullable: false },
				signedPreKey: { type: 'string', optional: false, nullable: false },
				signedPreKeySig: { type: 'string', optional: false, nullable: false },
				kyberPreKeyId: { type: 'number', optional: false, nullable: false },
				kyberPublic: { type: 'string', optional: false, nullable: false },
				kyberSig: { type: 'string', optional: false, nullable: false },
				oneTimePreKeyCount: { type: 'number', optional: false, nullable: false },
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		userId: { type: 'string', format: 'misskey:id' },
	},
	required: ['userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private chatService: ChatService,
		private chatE2eeService: ChatE2eeService,
	) {
		super(meta, paramDef, async (ps, me) => {
			await this.chatService.checkChatAvailability(me.id, 'read');
			return await this.chatE2eeService.bundles(ps.userId);
		});
	}
}
