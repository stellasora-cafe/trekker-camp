/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { toBase64Url } from '@trekker-camp/heartlink-crypto';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';
import { HeartlinkVaultService } from '@/core/heartlink/HeartlinkVaultService.js';
import { blobResponse } from '@/core/heartlink/api-schemas.js';
import { check, errors, zeroHash } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 240 },
	errors,
	res: {
		...blobResponse,
		properties: {
			...blobResponse.properties,
			pinReceipts: { type: 'string', optional: true, nullable: false },
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		kind: { type: 'string', minLength: 1, maxLength: 128 },
		objectId: { type: 'string', minLength: 1, maxLength: 128 },
		expectedHead: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]{64}$' },
		deviceId: { type: 'string', minLength: 1, maxLength: 128 },
		providerId: { type: 'string', minLength: 1, maxLength: 128 },
		keyGen: { type: 'integer', minimum: 1, maximum: 2147483647 },
		blob: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 900000 },
		signature: { type: 'string', minLength: 1, maxLength: 65536 },
		opId: { type: 'string', minLength: 1, maxLength: 128 },
		pinRelay: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 131072 },
		password: { type: 'string', minLength: 1, maxLength: 1024 },
		token: { type: 'string', minLength: 1, maxLength: 256 },
	},
	required: ['kind', 'objectId', 'expectedHead', 'deviceId', 'providerId', 'keyGen', 'blob', 'signature', 'opId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(vault: HeartlinkVaultService, identity: HeartlinkIdentityService) {
		super(meta, paramDef, async (ps, me) => {
			if (ps.kind === 'pin-slot' && ps.expectedHead !== toBase64Url(zeroHash)) {
				check(ps.password !== undefined, 'denied');
				await identity.reauthenticate(me.id, ps.password, ps.token);
			} else if (ps.password !== undefined) {
				await identity.reauthenticate(me.id, ps.password, ps.token);
			}
			return vault.put(me.id, ps);
		});
	}
}
