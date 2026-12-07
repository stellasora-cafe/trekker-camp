/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { In } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { ClipNotesRepository, ClipFavoritesRepository, ClipsRepository, MiUser } from '@/models/_.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/json-schema.js';
import type { } from '@/models/Blocking.js';
import type { MiClip } from '@/models/Clip.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class ClipEntityService {
	constructor(
		@Inject(DI.clipsRepository)
		private clipsRepository: ClipsRepository,

		@Inject(DI.clipNotesRepository)
		private clipNotesRepository: ClipNotesRepository,

		@Inject(DI.clipFavoritesRepository)
		private clipFavoritesRepository: ClipFavoritesRepository,

		private userEntityService: UserEntityService,
		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiClip['id'] | MiClip,
		me?: { id: MiUser['id'] } | null | undefined,
		hint?: {
			packedUser?: Packed<'UserLite'>;
			favoritedCount?: number;
			isFavorited?: boolean;
			notesCount?: number;
		},
	): Promise<Packed<'Clip'>> {
		const meId = me ? me.id : null;
		const clip = typeof src === 'object' ? src : await this.clipsRepository.findOneByOrFail({ id: src });

		return await awaitAll({
			id: clip.id,
			createdAt: this.idService.parse(clip.id).date.toISOString(),
			lastClippedAt: clip.lastClippedAt ? clip.lastClippedAt.toISOString() : null,
			userId: clip.userId,
			user: hint?.packedUser ?? this.userEntityService.pack(clip.user ?? clip.userId),
			name: clip.name,
			description: clip.description,
			isPublic: clip.isPublic,
			favoritedCount: hint?.favoritedCount ?? await this.clipFavoritesRepository.countBy({ clipId: clip.id }),
			isFavorited: meId ? hint?.isFavorited ?? await this.clipFavoritesRepository.exists({ where: { clipId: clip.id, userId: meId } }) : undefined,
			notesCount: (meId === clip.userId) ? hint?.notesCount ?? await this.clipNotesRepository.countBy({ clipId: clip.id }) : undefined,
		});
	}

	@bindThis
	public async packMany(
		clips: MiClip[],
		me?: { id: MiUser['id'] } | null | undefined,
	) {
		if (clips.length === 0) return [];
		const ids = clips.map(clip => clip.id);
		const ownedIds = clips.filter(clip => clip.userId === me?.id).map(clip => clip.id);
		const authors = new Map(clips.map(clip => [clip.userId, clip.user ?? clip.userId]));
		const [users, favorites, counts] = await Promise.all([
			this.userEntityService.packMany([...authors.values()], me),
			this.clipFavoritesRepository.createQueryBuilder('favorite')
				.select('favorite.clipId', 'id')
				.addSelect('COUNT(*)', 'count')
				.addSelect('BOOL_OR(favorite.userId = :viewer)', 'mine')
				.setParameter('viewer', me?.id ?? null)
				.where({ clipId: In(ids) }).groupBy('favorite.clipId')
				.getRawMany<{ id: string; count: string; mine: boolean | null }>(),
			ownedIds.length ? this.clipNotesRepository.createQueryBuilder('note')
				.select('note.clipId', 'id').addSelect('COUNT(*)', 'count')
				.where({ clipId: In(ownedIds) }).groupBy('note.clipId')
				.getRawMany<{ id: string; count: string }>() : [],
		]);
		const userMap = new Map(users.map(user => [user.id, user]));
		const favoriteMap = new Map(favorites.map(row => [row.id, row]));
		const noteMap = new Map(counts.map(row => [row.id, Number(row.count)]));
		return Promise.all(clips.map(clip => {
			const favorite = favoriteMap.get(clip.id);
			return this.pack(clip, me, {
				packedUser: userMap.get(clip.userId),
				favoritedCount: Number(favorite?.count ?? 0),
				isFavorited: favorite?.mine ?? false,
				notesCount: noteMap.get(clip.id) ?? 0,
			});
		}));
	}
}
