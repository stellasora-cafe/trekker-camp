/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkVaultService } from '@/core/heartlink/HeartlinkVaultService.js';
import { blobResponse } from '@/core/heartlink/api-schemas.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: {
		type: 'object',
		properties: {
			...blobResponse.properties,
			updates: { type: 'array', items: blobResponse, optional: true },
			more: { type: 'boolean', optional: true },
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		kind: { type: 'string', minLength: 1, maxLength: 128 },
		objectId: { type: 'string', minLength: 1, maxLength: 128 },
		includePinUpdates: { type: 'boolean' },
		revision: { type: 'integer', minimum: 1, maximum: 2147483647 },
	},
	required: ['kind', 'objectId', 'revision'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(vault: HeartlinkVaultService) {
		super(meta, paramDef, async (ps, me) => {
			return vault.get(me.id, ps.kind, ps.objectId, ps.revision, ps.includePinUpdates);
		});
	}
}
