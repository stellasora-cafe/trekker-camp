/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { In } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { NoteFavoritesRepository, NotesRepository } from '@/models/_.js';
import type { } from '@/models/Blocking.js';
import type { MiUser } from '@/models/User.js';
import type { MiNoteFavorite } from '@/models/NoteFavorite.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { NoteEntityService } from './NoteEntityService.js';

@Injectable()
export class NoteFavoriteEntityService {
	constructor(
		@Inject(DI.noteFavoritesRepository)
		private noteFavoritesRepository: NoteFavoritesRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private noteEntityService: NoteEntityService,
		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiNoteFavorite['id'] | MiNoteFavorite,
		me?: { id: MiUser['id'] } | null | undefined,
	) {
		const favorite = typeof src === 'object' ? src : await this.noteFavoritesRepository.findOneByOrFail({ id: src });

		return {
			id: favorite.id,
			createdAt: this.idService.parse(favorite.id).date.toISOString(),
			noteId: favorite.noteId,
			note: await this.noteEntityService.pack(favorite.note ?? favorite.noteId, me),
		};
	}

	@bindThis
	public async packMany(
		favorites: MiNoteFavorite[],
		me: { id: MiUser['id'] },
	) {
		if (favorites.length === 0) return [];
		const missingIds = [...new Set(favorites.flatMap(favorite => favorite.note ? [] : [favorite.noteId]))];
		const loaded = missingIds.length > 0 ? await this.notesRepository.findBy({ id: In(missingIds) }) : [];
		const loadedById = new Map(loaded.map(note => [note.id, note]));
		const notes = favorites.map(favorite => favorite.note ?? loadedById.get(favorite.noteId));
		const packed = await this.noteEntityService.packMany(notes.filter(note => note != null), me, { directReactionLookup: true });
		const packedById = new Map(packed.map(note => [note.id, note]));
		return Promise.all(favorites.map(favorite => {
			const note = packedById.get(favorite.noteId);
			return note ? {
				id: favorite.id,
				createdAt: this.idService.parse(favorite.id).date.toISOString(),
				noteId: favorite.noteId,
				note,
			} : this.pack(favorite, me);
		}));
	}
}
