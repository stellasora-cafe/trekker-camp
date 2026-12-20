/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import ms from 'ms';
import { DI } from '@/di-symbols.js';
import type { NotesRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { editConflict, editUnavailable, NoteCreateService } from '@/core/NoteCreateService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { ApiError } from '../../error.js';
import { meta as createMeta, paramDef as createParams } from './create.js';

export const meta = {
	tags: ['notes'],
	description: 'Edit an eligible original post or quote in place. Requires the current revision. Earlier replies remain accessible by direct link.',
	requireCredential: true,
	prohibitMoved: true,
	kind: 'write:notes',
	limit: { duration: ms('1hour'), max: 300 },
	res: { type: 'object', optional: false, nullable: false, ref: 'Note' },
	errors: {
		editUnavailable,
		editConflict,
		noSuchFile: createMeta.errors.noSuchFile,
		containsProhibitedWords: createMeta.errors.containsProhibitedWords,
		containsTooManyMentions: createMeta.errors.containsTooManyMentions,
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		revision: { type: 'integer', minimum: 0 },
		text: createParams.properties.text,
		cw: createParams.properties.cw,
		fileIds: createParams.properties.fileIds,
	},
	required: ['noteId', 'revision', 'text', 'cw'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.notesRepository) private notesRepository: NotesRepository,
		private noteEntityService: NoteEntityService,
		private noteCreateService: NoteCreateService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const original = await this.notesRepository.findOneBy({ id: ps.noteId, userId: me.id });
			if (!original || original.replyId || original.hasPoll || (!ps.text?.trim() && !ps.fileIds?.length)) {
				throw new ApiError(meta.errors.editUnavailable);
			}
			if (ps.revision !== original.revision) throw new ApiError(meta.errors.editConflict);
			try {
				// Never accept a new author, audience, channel, poll or quote target from the client.
				const updated = await this.noteCreateService.fetchAndCreate(me, {
					edit: original,
					createdAt: new Date(),
					text: ps.text,
					cw: ps.cw,
					fileIds: ps.fileIds ?? [],
					replyId: null,
					renoteId: original.renoteId,
					poll: null,
					localOnly: original.localOnly,
					channelId: original.channelId,
					visibility: original.visibility,
					visibleUserIds: original.visibleUserIds,
					reactionAcceptance: original.reactionAcceptance,
				});
				return this.noteEntityService.pack(updated, me);
			} catch (err) {
				if (err instanceof IdentifiableError) {
					throw new ApiError(Object.values(meta.errors).find(error => error.id === err.id) ?? meta.errors.editUnavailable);
				}
				throw err;
			}
		});
	}
}
