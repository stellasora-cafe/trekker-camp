/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { MiMeta, NotesRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['notes'],

	requireCredential: false,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Note',
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: 'e1035875-9551-45ec-afa8-1ded1fcb53c8',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		offset: { type: 'integer', default: 0 },
	},
	required: ['noteId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.meta)
		private serverSettings: MiMeta,

		private noteEntityService: NoteEntityService,
	) {
		super(meta, paramDef, async (ps, me) => {
			if (me == null && this.serverSettings.ugcVisibilityForVisitor === 'none') return [];

			const [note] = await this.notesRepository.query<{ id: string; userHost: string | null; replyId: string | null; replyRevision: number }[]>(
				'SELECT id, "userHost", "replyId", "replyRevision" FROM note WHERE id = $1', [ps.noteId],
			);
			if (!note || note.userHost != null) throw new ApiError(meta.errors.noSuchNote);
			if (note.replyId == null) return [];

			const offset = Math.max(0, ps.offset);
			const conversation = await this.notesRepository.createQueryBuilder('note')
				.addCommonTableExpression(`
					SELECT ancestor.id, ancestor."replyId", ancestor."replyRevision", 1 AS depth, ARRAY[CAST(:rootId AS text), ancestor.id::text] AS visited
					FROM note ancestor
					WHERE ancestor.id = :replyId AND ancestor.id <> :rootId AND ancestor.revision = :replyRevision
					UNION ALL
					SELECT ancestor.id, ancestor."replyId", ancestor."replyRevision", chain.depth + 1, chain.visited || ancestor.id::text
					FROM note ancestor
					INNER JOIN conversation chain ON ancestor.id = chain."replyId" AND ancestor.revision = chain."replyRevision"
					WHERE chain.depth < CAST(:depthLimit AS numeric) AND NOT ancestor.id::text = ANY(chain.visited)
				`, 'conversation', { recursive: true })
				.innerJoin('conversation', 'chain', 'chain.id = note.id')
				.setParameters({ rootId: note.id, replyId: note.replyId, replyRevision: note.replyRevision, depthLimit: offset + ps.limit })
				.orderBy('chain.depth', 'ASC')
				.getMany();
			return this.noteEntityService.packMany(conversation.slice(offset, offset + ps.limit), me);
		});
	}
}
