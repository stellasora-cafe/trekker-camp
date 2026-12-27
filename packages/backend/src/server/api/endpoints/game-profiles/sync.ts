/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { syncParams, syncResponse } from '@/core/game-profiles/schema.js';
import { mergeSnapshot, snapshot, validateSnapshot } from '@/core/game-profiles/profiles.js';
import { requireBinding, staleBinding, withOwner } from '@/core/game-profiles/storage.js';
import { ApiError } from '@/server/api/error.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Exchange observed game data for the merged snapshot. Send Unix milliseconds for profileAt and affinityAt, Unix seconds for draw groups. An empty update restores a device.',
	limit: { duration: 60_000, max: 120 },
	requireCredential: true, kind: 'write:game-profiles',
	res: syncResponse,
	errors: {
		readRequired: {
			message: 'Read permission is also required.', code: 'GAME_PROFILE_READ_REQUIRED',
			id: '432077e6-da5d-4504-9663-946028611e55', kind: 'permission',
		},
		staleBinding: staleBinding('ca890a95-962d-42d1-9946-37072a940c45'),
		invalidSnapshot: {
			message: 'Invalid game data or observation timestamp.', code: 'INVALID_GAME_SNAPSHOT',
			id: '5ce7600a-01ad-48d7-969c-dbc861bbc48e',
		},
	},
} as const;

export const paramDef = syncParams;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (ps, me, token) => {
			if (token && !token.permission.includes('read:game-profiles')) throw new ApiError(meta.errors.readRequired);
			const now = Date.now();
			if (!validateSnapshot(ps, now)) throw new ApiError(meta.errors.invalidSnapshot);
			return withOwner(db, me.id, async manager => {
				const row = await requireBinding(manager, me.id, ps, meta.errors.staleBinding);
				if (mergeSnapshot(row, ps, now)) await manager.save(row);
				return snapshot(row);
			});
		});
	}
}
