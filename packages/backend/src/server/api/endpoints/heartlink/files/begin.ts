/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { HeartlinkFileService } from '@/core/heartlink/HeartlinkFileService.js';
import { errors } from '@/core/heartlink/protocol.js';

export const meta = {
	tags: ['chat'], requireCredential: true, secure: true, kind: 'write:chat',
	limit: { duration: 60000, max: 900 }, errors,
	res: { type: 'object', properties: { blobId: { type: 'string' } } },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		convId: { type: 'string', pattern: '^[A-Za-z0-9_-]{64}$' },
		blobId: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$' },
		streamKind: { type: 'string', enum: ['original', 'thumbnail'] },
		expectedParts: { type: 'integer', minimum: 1, maximum: 4294967295 },
		expectedBytes: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
	},
	required: ['convId', 'blobId', 'streamKind', 'expectedParts', 'expectedBytes'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(service: HeartlinkFileService) {
		super(meta, paramDef, async (ps, me) => service.begin(me.id, ps));
	}
}
