/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { bindingParams } from '@/core/game-profiles/schema.js';
import { requireBinding, staleBinding, unbind, withOwner } from '@/core/game-profiles/storage.js';

export const meta = {
	tags: ['game-profiles'],
	description: 'Stop synchronization and hide this card while retaining its archive. Earlier revisions stop working immediately.',
	limit: { duration: 60_000, max: 120 },
	requireCredential: true, kind: 'write:game-profiles',
	errors: { staleBinding: staleBinding('176ae54b-9d0f-4c1c-bc41-000c6a9d4599') },
} as const;

export const paramDef = bindingParams;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(@Inject(DI.db) db: DataSource) {
		super(meta, paramDef, async (ps, me) => {
			await withOwner(db, me.id, async manager => {
				const row = await requireBinding(manager, me.id, ps, meta.errors.staleBinding);
				await unbind(manager, row);
			});
		});
	}
}
