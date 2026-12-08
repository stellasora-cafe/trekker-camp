/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { PagesRepository } from '@/models/_.js';
import { MemorySingleCache } from '@/misc/cache.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { PageEntityService } from '@/core/entities/PageEntityService.js';
import type { Packed } from '@/misc/json-schema.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['pages'],

	requireCredential: false,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Page',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.pagesRepository)
		private pagesRepository: PagesRepository,

		private pageEntityService: PageEntityService,
	) {
		const cache = new MemorySingleCache<Packed<'Page'>[]>(1000);
		super(meta, paramDef, (ps, me) => {
			const fetch = async () => {
				const query = this.pagesRepository.createQueryBuilder('page')
					.where('page.visibility = \'public\'')
					.andWhere('page.likedCount > 0')
					.orderBy('page.likedCount', 'DESC');

				const pages = await query.limit(10).getMany();

				return this.pageEntityService.packMany(pages, me);
			};
			return me || process.env.NODE_ENV === 'test' ? fetch() : cache.fetch(fetch);
		});
	}
}
