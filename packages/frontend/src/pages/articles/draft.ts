/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { del, get, keys, set } from 'idb-keyval';
import { onBeforeUnmount, onMounted, ref, watch, toRaw } from 'vue';
import type { entities } from 'misskey-js';
import { buildIndexMap } from '@@/js/mfm-inline-image.js';
import { mainRouter } from '@/router.js';
import { globalEvents } from '@/events.js';
import { ensureSignin } from '@/i.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { store } from '@/store.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { articleCount, articleLimit, articleImages, remapArticleImages } from '@/utility/article-mfm.js';

export type ArticleForm = {
	title: string;
	intro: string;
	body: string;
	coverId: string | null;
	files: entities.DriveFile[];
	visibility: 'public' | 'home' | 'followers';
	cw: string;
};

type Recovery = { id: string | null; form: ArticleForm };

export function publicationForm(form: ArticleForm): ArticleForm {
	const positions = articleImages(form.body);
	const used = new Set(positions.values());
	const files = form.files.filter((file, index) => file.id === form.coverId || used.has(index + 1));
	if (files.length === form.files.length) return form;
	const map = buildIndexMap(form.files.map(file => file.id), files.map(file => file.id));
	return { ...form, files, body: remapArticleImages(form.body, map, positions) };
}

export function articlePayload(form: ArticleForm) {
	return {
		article: {
			title: form.title,
			intro: form.intro || undefined,
			body: form.body,
			coverId: form.coverId,
			fileIds: form.files.map(file => file.id),
		},
		localOnly: true,
		visibility: form.visibility,
		cw: form.cw.trim() || null,
	};
}

export function articleForm(note: entities.NoteDraft | entities.Note): ArticleForm {
	const article = note.article!;
	const files = note.files ?? [];
	const indices = buildIndexMap(note.fileIds ?? [], files.map(file => file.id));
	return {
		title: article.title,
		intro: article.intro ?? '',
		body: remapArticleImages(article.body ?? note.text ?? '', n => indices(n) ?? 0),
		coverId: files.some(file => file.id === article.coverId) ? article.coverId : null,
		files,
		visibility: note.visibility === 'specified' ? 'followers' : note.visibility,
		cw: note.cw ?? '',
	};
}

export function recoveryKey(userId: string, key: string) {
	return 'article:' + userId + ':' + key;
}

export function draftIdForKey(userId: string, key: string) {
	if (key !== 'new' && !key.startsWith('new-')) return key;
	try {
		return sessionStorage.getItem(recoveryKey(userId, key));
	} catch {
		return null;
	}
}

export async function localArticles(userId: string) {
	const prefix = recoveryKey(userId, '');
	const articles: { key: string; title: string }[] = [];
	for (const key of await keys()) {
		if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
		const local = await get<Recovery>(key);
		if (local) articles.push({ key: key.slice(prefix.length), title: local.form.title });
	}
	return articles;
}

export function useArticleDraft(key: string, onSaved: (draft: entities.NoteDraft) => void) {
	const user = ensureSignin();
	const id = ref(draftIdForKey(user.id, key));
	const sessionKey = recoveryKey(user.id, key);
	let recovery = recoveryKey(user.id, id.value ?? key);
	const t = i18n.ts._article;
	const visibility = prefer.s.rememberNoteVisibility ? store.s.visibility : prefer.s.defaultNoteVisibility;
	const form = ref<ArticleForm>({
		title: '', intro: '', body: '', coverId: null, files: [], cw: '',
		visibility: visibility === 'specified' ? 'followers' : visibility === 'public' && !user.policies.canPublicNote ? 'home' : visibility,
	});
	const ready = ref(false);
	const error = ref(false);
	const status = ref('');
	const warning = ref(false);
	let pending: Promise<void> | null = null;
	let timer: number | undefined;
	let backupTimer: number | undefined;
	let revision = 0;
	let synced = 0;
	let closed = false;
	let nextAutosave = 0;

	async function restore() {
		error.value = false;
		const local = await get<Recovery>(recovery).catch(() => null);
		if (local && (!id.value || !(await os.confirm({ type: 'question', text: t.restore })).canceled)) {
			form.value = local.form;
			id.value = local.id;
			ready.value = true;
			changed();
			return;
		}
		if (id.value) {
			try {
				const [draft] = await misskeyApi('notes/drafts/list', { draftId: id.value, isArticle: true }, user.token);
				if (!draft?.article) throw new Error(t.draftMissing);
				form.value = articleForm(draft);
				status.value = t.saved;
			} catch {
				error.value = true;
				return;
			}
		}
		ready.value = true;
	}

	async function backup() {
		if (closed || revision === synced) return false;
		try {
			await set(recovery, { id: id.value, form: { ...toRaw(form.value), files: form.value.files.map(file => toRaw(file)) } });
			return true;
		} catch {
			return false;
		}
	}

	async function persist() {
		while (!closed && revision !== synced) {
			const saving = revision;
			status.value = t.saving;
			warning.value = false;
			if (articleCount(form.value.body) > articleLimit) {
				await backup();
				status.value = t.full;
				warning.value = true;
				return;
			}
			const payload = articlePayload(form.value);
			// Draft updates have a budget of 300 requests per hour. Manual saves stay immediate.
			nextAutosave = Date.now() + 15000;
			try {
				const draft = id.value
					? (await misskeyApi('notes/drafts/update', { draftId: id.value, ...payload }, user.token)).updatedDraft
					: (await misskeyApi('notes/drafts/create', payload, user.token)).createdDraft;
				const previous = recovery;
				id.value = draft.id;
				synced = saving;
				recovery = recoveryKey(user.id, draft.id);
				if (previous !== recovery) {
					// Stay in the same editor while the new draft acquires its server ID.
					try {
						sessionStorage.setItem(sessionKey, draft.id);
					} catch {
						// The saved draft remains accessible from the article list.
					}
					if (synced === revision || await backup()) await del(previous).catch(() => {});
				}
				onSaved(draft);
				if (synced === revision) {
					window.clearTimeout(backupTimer);
					await del(recovery).catch(() => {});
					status.value = t.saved;
				}
			} catch (err) {
				const full = (err as { code?: string })?.code === 'TOO_MANY_DRAFTS';
				status.value = await backup() ? (full ? i18n.ts._longNote.autosaveFull : t.localOnly) : t.saveFailed;
				warning.value = true;
				return;
			}
		}
	}

	function save() {
		window.clearTimeout(timer);
		if (!pending) pending = persist().finally(() => { pending = null; });
		return pending;
	}

	function changed() {
		if (closed || !ready.value) return;
		if (id.value == null && !form.value.title && !form.value.body && !form.value.files.length && !revision) return;
		revision++;
		status.value = t.unsaved;
		window.clearTimeout(backupTimer);
		window.clearTimeout(timer);
		backupTimer = window.setTimeout(backup, 400);
		timer = window.setTimeout(save, Math.max(3000, nextAutosave - Date.now()));
	}

	function guard(event: BeforeUnloadEvent) {
		if (closed || revision === synced) return;
		void backup();
		event.preventDefault();
		event.returnValue = true;
	}

	async function finish() {
		closed = true;
		if (sessionKey !== recovery) {
			try {
				sessionStorage.removeItem(sessionKey);
			} catch {
				// Session storage may be unavailable.
			}
		}
		window.clearTimeout(timer);
		window.clearTimeout(backupTimer);
		await del(recovery).catch(() => {});
	}

	watch(form, changed, { deep: 2, flush: 'sync' });
	onMounted(() => {
		window.addEventListener('beforeunload', guard);
		void restore();
	});
	onBeforeUnmount(() => {
		window.removeEventListener('beforeunload', guard);
		window.clearTimeout(timer);
		window.clearTimeout(backupTimer);
		if (!closed && revision !== synced) {
			void backup();
			void save();
		}
	});

	return { form, id, ready, status, warning, error, restore, save, finish };
}

export async function editArticle(note: entities.Note) {
	const user = ensureSignin();
	if (!note.article || note.userId !== user.id) return;
	const t = i18n.ts._article;
	const result = await os.confirm({ type: 'warning', title: t.edit, text: t.editConfirm });
	if (result.canceled) return;
	try {
		const full = await os.apiWithDialog('notes/show', { noteId: note.id, withArticleBody: true }, user.token);
		if (full.article?.body == null) return os.alert({ type: 'error', text: t.missingArticle });
		if (full.fileIds?.some(id => !full.files?.some(file => file.id === id))) {
			return os.alert({ type: 'error', text: t.cannotEditMissingMedia });
		}
		const { createdDraft } = await os.apiWithDialog('notes/drafts/create', articlePayload(articleForm(full)), user.token);
		await os.apiWithDialog('notes/delete', { noteId: note.id }, user.token);
		globalEvents.emit('noteDeleted', note.id);
		mainRouter.push('/articles/:draftId', { params: { draftId: createdDraft.id } });
	} catch {
		// API errors are displayed by apiWithDialog. Never remove the source before a draft exists.
	}
}
