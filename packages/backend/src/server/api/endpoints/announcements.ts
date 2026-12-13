/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { QueryService } from '@/core/QueryService.js';
import { AnnouncementEntityService } from '@/core/entities/AnnouncementEntityService.js';
import { DI } from '@/di-symbols.js';
import { MemorySingleCache } from '@/misc/cache.js';
import type { Packed } from '@/misc/json-schema.js';
import type { AnnouncementsRepository } from '@/models/_.js';

export const meta = {
	tags: ['meta'],

	requireCredential: false,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Announcement',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
		sinceDate: { type: 'integer' },
		untilDate: { type: 'integer' },
		isActive: { type: 'boolean', default: true },
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.announcementsRepository)
		private announcementsRepository: AnnouncementsRepository,

		private queryService: QueryService,
		private announcementEntityService: AnnouncementEntityService,
	) {
		const guestCaches = new Map<number, MemorySingleCache<Packed<'Announcement'>[]>>();
		super(meta, paramDef, (ps, me) => {
			const fetch = async () => {
				const now = new Date();
				const query = this.queryService.makePaginationQuery(this.announcementsRepository.createQueryBuilder('announcement'), ps.sinceId, ps.untilId, ps.sinceDate, ps.untilDate)
					.andWhere(me ? '(announcement.userId = :meId OR announcement.userId IS NULL)' : 'announcement.userId IS NULL', { meId: me?.id });

				if (ps.isActive) {
					query.andWhere('announcement.isActive = true')
						.andWhere('(announcement.autoArchiveAt IS NULL OR announcement.autoArchiveAt > :now)', { now });
				} else {
					query.andWhere('(announcement.isActive = false OR announcement.autoArchiveAt <= :now)', { now });
				}

				query.limit(ps.limit);
				const announcements = await query.getMany();
				return announcements.length === 0 ? [] : this.announcementEntityService.packMany(announcements, me);
			};
			if (process.env.NODE_ENV === 'test' || me || !ps.isActive ||
				ps.sinceId != null || ps.untilId != null || ps.sinceDate != null || ps.untilDate != null) return fetch();

			let cache = guestCaches.get(ps.limit);
			if (!cache) {
				cache = new MemorySingleCache(1000);
				guestCaches.set(ps.limit, cache);
			}
			return cache.fetch(fetch);
		});
	}
}
