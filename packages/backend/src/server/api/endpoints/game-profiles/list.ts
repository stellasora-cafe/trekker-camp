/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { summaryResponse } from '@/core/game-profiles/schema.js';
import { summary } from '@/core/game-profiles/profiles.js';
import { MiGameProfile } from '@/models/GameProfile.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Identify the authorizing camp account and list only its own game bindings, including inactive archives.',
	limit: { duration: 60_000, max: 120 },
	requireCredential: true, kind: 'read:game-profiles',
	res: {
		type: 'object',
		properties: {
			ownerId: { type: 'string' }, username: { type: 'string' },
			profiles: { type: 'array', items: summaryResponse },
		},
	},
} as const;

export const paramDef = { type: 'object', properties: {}, required: [] } as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (_ps, me) => {
			const rows = await db.manager.find(MiGameProfile, {
				where: { userId: me.id }, order: { active: 'DESC', primary: 'DESC', id: 'ASC' },
				select: { id: true, uid: true, region: true, revision: true, active: true, profile: true },
			});
			return { ownerId: me.id, username: me.username, profiles: rows.map(summary) };
		});
	}
}
