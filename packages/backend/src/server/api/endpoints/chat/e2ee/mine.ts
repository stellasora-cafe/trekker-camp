/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ChatService } from '@/core/ChatService.js';
import { ChatE2eeService } from '@/core/ChatE2eeService.js';

export const meta = {
	tags: ['chat'],

	requireCredential: true,

	kind: 'read:chat',

	res: {
		type: 'object',
		optional: false, nullable: true,
		properties: {
			deviceId: { type: 'number', optional: false, nullable: false },
			deviceClass: { type: 'string', optional: false, nullable: false },
			identityEd25519: { type: 'string', optional: false, nullable: false },
			oneTimePreKeyCount: { type: 'number', optional: false, nullable: false },
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {},
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private chatService: ChatService,
		private chatE2eeService: ChatE2eeService,
	) {
		super(meta, paramDef, async (_ps, me) => {
			await this.chatService.checkChatAvailability(me.id, 'read');
			return await this.chatE2eeService.mine(me.id);
		});
	}
}
