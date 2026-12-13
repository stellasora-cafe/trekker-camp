/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { MiNote, NoteReactionsRepository, NotesRepository } from '@/models/_.js';
import { MiNoteReaction } from '@/models/NoteReaction.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { NoteReactionEntityService } from '@/core/entities/NoteReactionEntityService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { QueryService } from '@/core/QueryService.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['notes', 'reactions'],

	requireCredential: false,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'NoteReaction',
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: '263fff3d-d0e1-4af4-bea7-8408059b451a',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		type: { type: 'string', nullable: true },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
		sinceDate: { type: 'integer' },
		untilDate: { type: 'integer' },
	},
	required: ['noteId'],
} as const;

type ReactionNote = Pick<MiNote, 'id' | 'userId' | 'userHost' | 'visibility' | 'visibleUserIds' | 'replyUserId' | 'mentions'>;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private noteReactionEntityService: NoteReactionEntityService,
		private noteEntityService: NoteEntityService,
		private queryService: QueryService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const noteQuery = this.notesRepository.createQueryBuilder('note')
				.select('note.id', 'id')
				.addSelect('note.userId', 'userId')
				.addSelect('note.userHost', 'userHost')
				.addSelect('note.visibility', 'visibility')
				.addSelect('note.visibleUserIds', 'visibleUserIds')
				.addSelect('note.replyUserId', 'replyUserId')
				.addSelect('note.mentions', 'mentions')
				.where('note.id = :id', { id: ps.noteId });
			const reactionExists = noteQuery.subQuery().select('1').from(MiNoteReaction, 'reaction')
				.where('reaction.noteId = note.id');
			const note = await noteQuery.addSelect(`EXISTS ${reactionExists.getQuery()}`, 'hasReactions')
				.getRawOne<ReactionNote & { hasReactions: boolean }>();

			if (note == null || note.userHost != null || !await this.noteEntityService.isVisibleForMe(note, me?.id ?? null)) {
				throw new ApiError(meta.errors.noSuchNote);
			}
			if (!note.hasReactions) return [];

			const query = this.queryService.makePaginationQuery(this.noteReactionsRepository.createQueryBuilder('reaction'), ps.sinceId, ps.untilId, ps.sinceDate, ps.untilDate)
				.andWhere('reaction.noteId = :noteId', { noteId: note.id })
				.leftJoinAndSelect('reaction.user', 'user');

			if (ps.type) {
				// ローカルリアクションはホスト名が . とされているが
				// DB 上ではそうではないので、必要に応じて変換
				const suffix = '@.:';
				const type = ps.type.endsWith(suffix) ? ps.type.slice(0, ps.type.length - suffix.length) + ':' : ps.type;
				query.andWhere('reaction.reaction = :type', { type });
			}

			const reactions = await query.limit(ps.limit).getMany();

			return reactions.length === 0 ? [] : this.noteReactionEntityService.packMany(reactions, me);
		});
	}
}
