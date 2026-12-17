/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref } from 'vue';
import type { entities } from 'misskey-js';
import { useGlobalEvent } from '@/events.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { getAppearNote } from '@/utility/get-appear-note.js';
import { getCopyNoteLinkMenu, getShareNoteMenu, setNoteFavorite } from '@/utility/get-note-menu.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { pleaseLogin } from '@/utility/please-login.js';

export function useArticleActions(note: entities.Note) {
	const article = getAppearNote(note) ?? note;
	const noteId = article.id;
	const favorited = ref(false);
	const savingFavorite = ref(false);
	let hasState = false;

	useGlobalEvent('noteFavoriteChanged', (id, value) => {
		if (id !== noteId) return;
		favorited.value = value;
		hasState = true;
	});

	const initialState = $i ? misskeyApi('notes/state', { noteId }).then(state => {
		// A menu action may already have supplied a newer state.
		if (hasState) return;
		favorited.value = state.isFavorited;
		hasState = true;
	}).catch(() => null) : null;

	async function toggleFavorite(): Promise<void> {
		if (savingFavorite.value) return;
		savingFavorite.value = true;
		try {
			if (!await pleaseLogin()) return;
			await initialState;
			if (!hasState) {
				const state = await os.apiWithDialog('notes/state', { noteId }).catch(() => null);
				if (!state) return;
				if (!hasState) favorited.value = state.isFavorited;
			}
			await setNoteFavorite(noteId, !favorited.value);
		} finally {
			savingFavorite.value = false;
		}
	}

	function share(event: MouseEvent): void {
		os.popupMenu([
			getCopyNoteLinkMenu(article, i18n.ts.copyLink),
			getShareNoteMenu(article),
		], event.currentTarget);
	}

	return { favorited, savingFavorite, toggleFavorite, share };
}
