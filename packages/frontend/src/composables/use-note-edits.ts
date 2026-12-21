/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { entities } from 'misskey-js';
import type { IPaginator } from '@/utility/paginator.js';
import { useGlobalEvent } from '@/events.js';

// The note renderer parses MFM and attachments at setup. Remount only the rows whose content changed.
export function noteRenderKey(note: entities.Note) {
	return [note.id, note.revision, note.renote?.revision, note.replyToPreviousVersion].join(':');
}

export function applyNoteEdit(note: entities.Note, updated: entities.Note): entities.Note {
	const revision = updated.revision ?? 0;
	if (note.id === updated.id && (note.revision ?? 0) < revision) return updated;
	if (note.replyId === updated.id && note.reply && (note.reply.revision ?? 0) < revision) {
		return { ...note, reply: null, replyToPreviousVersion: true };
	}
	if (note.renoteId === updated.id && (note.renote?.revision ?? 0) < revision) {
		return { ...note, renote: updated };
	}
	return note;
}

export function useNoteEdits(getPaginator: () => IPaginator<entities.Note>) {
	useGlobalEvent('noteEdited', updated => {
		const paginator = getPaginator();
		paginator.updateItem(updated.id, current => applyNoteEdit(current, updated));
		for (const note of paginator.items.value) {
			if (note.renoteId === updated.id || note.replyId === updated.id) {
				paginator.updateItem(note.id, current => applyNoteEdit(current, updated));
			}
		}
	});
}
