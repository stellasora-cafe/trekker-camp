/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { MiArticle } from '@/models/Article.js';
import { RoleService } from '@/core/RoleService.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '../../error.js';
import { meta as showMeta } from './show.js';

export const meta = {
	tags: ['notes'],
	description: 'Remove a publication at its current revision. Independent posts sharing its URL remain available.',
	requireCredential: true,
	kind: 'write:notes',
	errors: showMeta.errors,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		articleId: { type: 'string', format: 'misskey:id' },
		revision: { type: 'integer', minimum: 0 },
	},
	required: ['articleId', 'revision'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.db) private db: DataSource,
		private roleService: RoleService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const result = await this.db.getRepository(MiArticle).delete({
				id: ps.articleId, revision: ps.revision,
				...await this.roleService.isModerator(me) ? {} : { userId: me.id },
			});
			if (!result.affected) throw new ApiError(meta.errors.noSuchArticle);
		});
	}
}
