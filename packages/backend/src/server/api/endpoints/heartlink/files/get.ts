/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkFileService } from '@/core/heartlink/HeartlinkFileService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'read:chat',
	limit: { duration: 60000, max: 900 }, errors,
	res: { type: 'object', properties: { manifest: { type: 'string' }, ciphertext: { type: 'string', optional: true } } },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		convId: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		blobId: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$' },
		index: { type: 'integer', minimum: 0, maximum: 4294967294 },
		reportId: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['convId', 'blobId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkFileService) {
		super(meta, paramDef, async (ps, me, token) => service.get(me.id, ps, ps.index, ps.reportId, token));
	}
}
