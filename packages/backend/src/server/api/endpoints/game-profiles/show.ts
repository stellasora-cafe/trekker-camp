/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { cardId, cardResponse } from '@/core/game-profiles/schema.js';
import { readCards } from '@/core/game-profiles/storage.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Read cards filtered for the viewer. Audience can only narrow access. Summary omits history, ranking and affinity arrays.',
	limit: { duration: 60_000, max: 120 },
	requireCredential: false, kind: 'read:game-profiles',
	res: { type: 'object', properties: { profiles: { type: 'array', items: cardResponse } } },
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		userId: { type: 'string', format: 'misskey:id' }, cardId,
		audience: { type: 'string', enum: ['public', 'followers'] }, summary: { type: 'boolean' },
	},
	required: ['userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (ps, me) => {
			const viewer = me && !me.isSuspended && !me.isDeleted ? me.id : undefined;
			return { profiles: await readCards(db.manager, ps.userId, viewer, ps.audience, ps.cardId, ps.summary) };
		});
	}
}
