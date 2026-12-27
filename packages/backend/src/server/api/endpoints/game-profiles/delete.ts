/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { bindingParams } from '@/core/game-profiles/schema.js';
import { requireBinding, staleBinding, withOwner } from '@/core/game-profiles/storage.js';
import { MiGameProfile } from '@/models/GameProfile.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Permanently remove an inactive archive from the signed-in account. Unbind it first.',
	limit: { duration: 60_000, max: 120 },
	requireCredential: true, secure: true,
	errors: { staleBinding: staleBinding('2d9206b9-3d53-422d-955f-5a9ea310c44a') },
} as const;

export const paramDef = bindingParams;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (ps, me) => {
			await withOwner(db, me.id, async manager => {
				const row = await requireBinding(manager, me.id, ps, meta.errors.staleBinding, false);
				await manager.delete(MiGameProfile, { id: row.id, userId: me.id, active: false });
			});
		});
	}
}
