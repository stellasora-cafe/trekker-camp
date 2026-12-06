/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';
import { deviceResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: { type: 'array', items: deviceResponse },
} as const;

export const paramDef = {
	type: 'object',
	properties: {

	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(identity: HeartlinkIdentityService) {
		super(meta, paramDef, async (ps, me) => {
			return (await identity.directory(me.id)).devices;
		});
	}
}
