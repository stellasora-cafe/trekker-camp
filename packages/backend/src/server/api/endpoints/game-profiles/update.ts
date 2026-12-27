/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { bindingParams, binding, visibility } from '@/core/game-profiles/schema.js';
import { requireBinding, staleBinding, withOwner } from '@/core/game-profiles/storage.js';
import { MiGameProfile } from '@/models/GameProfile.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Set field visibility or select the primary card for this signed-in camp account.',
	limit: { duration: 60_000, max: 120 },
	requireCredential: true, secure: true,
	errors: { staleBinding: staleBinding('b62f4e0f-eb38-475f-ac1b-56256765b6db') },
} as const;

export const paramDef = {
	...bindingParams, properties: { ...binding, primary: { type: 'boolean', const: true }, visibility },
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (ps, me) => {
			await withOwner(db, me.id, async manager => {
				const row = await requireBinding(manager, me.id, ps, meta.errors.staleBinding);
				if (ps.primary && !row.primary) {
					await manager.update(MiGameProfile, { userId: me.id, primary: true }, { primary: false });
					row.primary = true;
				}
				if (ps.visibility) Object.assign(row.visibility, ps.visibility);
				await manager.save(row);
			});
		});
	}
}
