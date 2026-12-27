/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { region, uid, summaryResponse } from '@/core/game-profiles/schema.js';
import { summary } from '@/core/game-profiles/profiles.js';
import { bind, withOwner } from '@/core/game-profiles/storage.js';
import { ApiError } from '@/server/api/error.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Bind a region and game UID to this camp account after confirmation. Rebinding retained data resets visibility to private.',
	limit: { duration: 60_000, max: 30 },
	requireCredential: true, kind: 'write:game-profiles',
	res: summaryResponse,
	errors: {
		readRequired: {
			message: 'Read permission is also required.', code: 'GAME_PROFILE_READ_REQUIRED',
			id: '8598c281-87f9-4f8d-ab61-ba4f14a5a0a4', kind: 'permission',
		},
	},
} as const;

export const paramDef = { type: 'object', properties: { region, uid }, required: ['region', 'uid'] } as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (ps, me, token) => {
			if (token && !token.permission.includes('read:game-profiles')) throw new ApiError(meta.errors.readRequired);
			return withOwner(db, me.id, async manager => summary(await bind(manager, me.id, ps.region, ps.uid)));
		});
	}
}
