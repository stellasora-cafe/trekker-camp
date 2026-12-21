<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="[]" :tabs="[]">
	<div :class="$style.page">
		<div :class="[$style.columns, { [$style.focus]: expanded && draftId, [$style.writing]: draftId }]">
			<aside :class="$style.list">
				<header :class="$style.controls">
					<div :class="$style.filter" role="group" :aria-label="t.filter">
						<button type="button" class="_button" :aria-pressed="tab === 'drafts'" @click="tab = 'drafts'">{{ i18n.ts.drafts }}</button>
						<button type="button" class="_button" :aria-pressed="tab === 'published'" @click="tab = 'published'">{{ t.published }}</button>
					</div>
					<button type="button" class="_button" :class="$style.write" @click="write"><i class="ti ti-feather"></i> {{ t.write }}</button>
				</header>
				<template v-if="tab === 'drafts'">
					<div v-for="local in recoveries" :key="local.key" :class="$style.row">
						<MkA :to="'/articles/' + local.key" :class="$style.entry">
							<i class="ti ti-cloud-off"></i>
							<div :class="$style.rowText">
								<strong>{{ local.title || t.untitled }}</strong>
								<span :class="$style.meta">{{ t.recover }}</span>
							</div>
						</MkA>
						<button type="button" class="_button" :class="$style.delete" :aria-label="t.discardLocal" @click="discardLocal(local.key)"><i class="ti ti-trash"></i></button>
					</div>
				</template>
				<MkPagination v-if="tab === 'drafts'" :paginator="drafts" :pullToRefresh="false">
					<template #empty><div v-if="!recoveries.length" :class="$style.empty">{{ t.emptyDrafts }}</div></template>
					<template #default="{ items }">
						<div v-for="draft in (items as entities.NoteDraft[])" :key="draft.id" :class="[$style.row, { [$style.selected]: selected === draft.id }]">
							<MkA :to="`/articles/${draft.id}`" :class="$style.entry">
								<div :class="$style.rowText">
									<strong>{{ draft.article?.title || t.untitled }}</strong>
									<span v-if="draft.text" :class="$style.snippet">{{ draftSnippet(draft.text) }}</span>
									<span :class="$style.meta"><MkTime :time="draft.createdAt"/> · {{ i18n.tsx._article.length({ n: (draft.article?.length ?? 0).toLocaleString() }) }}</span>
								</div>
								<MkImgWithBlurhash v-if="thumbnail(draft)" :class="$style.thumbnail" :src="thumbnail(draft)" :hash="null" alt=""/>
							</MkA>
							<button v-if="selected !== draft.id" v-tooltip="i18n.ts.delete" type="button" class="_button" :class="$style.delete" :aria-label="i18n.ts._drafts.delete" @click="discard(draft)"><i class="ti ti-trash"></i></button>
						</div>
					</template>
				</MkPagination>
				<MkPagination v-else :paginator="published" :pullToRefresh="false">
					<template #empty><div :class="$style.empty">{{ t.emptyPublished }}</div></template>
					<template #default="{ items }">
						<div v-for="note in (items as entities.Note[])" :key="note.id" :class="$style.row">
							<MkA :to="`/articles/read/${note.id}`" :class="$style.entry">
								<div :class="$style.rowText">
									<strong>{{ note.article?.title }}</strong>
									<span :class="$style.snippet">{{ note.cw || note.text }}</span>
									<span :class="$style.meta"><MkTime :time="note.editedAt ?? note.createdAt"/><span v-if="note.editedAt"> · {{ i18n.ts._noteEdit.edited }}</span> · {{ i18n.ts._visibility[note.visibility] }}</span>
								</div>
								<MkImgWithBlurhash v-if="thumbnail(note)" :class="$style.thumbnail" :src="thumbnail(note)" :hash="null" alt=""/>
							</MkA>
							<button v-tooltip="t.edit" type="button" class="_button" :class="$style.delete" :aria-label="t.edit" @click="editArticle(note)"><i class="ti ti-edit"></i></button>
						</div>
					</template>
				</MkPagination>
				<div v-if="tab === 'drafts'" :class="$style.quota">{{ t.quota }}</div>
			</aside>
			<main :class="$style.main">
				<Compose
					v-if="active && draftId" :key="draftId" ref="editor" :draftKey="draftId" :expanded="expanded"
					@expand="expanded = !expanded" @saved="saved" @back="back"
				/>
				<div v-else :class="$style.prompt">
					<i class="ti ti-article"></i>
					<h2>{{ tab === 'drafts' ? t.selectDraft : t.selectPublished }}</h2>
					<button type="button" class="_button" :class="$style.write" @click="write">{{ t.writeArticle }}</button>
				</div>
			</main>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { defineAsyncComponent, markRaw, ref, onActivated, onDeactivated, onMounted, useTemplateRef } from 'vue';
import type { entities } from 'misskey-js';
import { del } from 'idb-keyval';
import { Paginator } from '@/utility/paginator.js';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { definePage } from '@/page.js';
import { prefer } from '@/preferences.js';
import { useRouter } from '@/router.js';
import * as os from '@/os.js';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import MkPagination from '@/components/MkPagination.vue';
import { randomId } from '@/utility/random-id.js';
import { draftSnippet } from '@/utility/article-mfm.js';
import { recoveryKey, editArticle, isDraftConflict, localArticles, draftIdForKey } from './draft.js';

const Compose = defineAsyncComponent(() => import('./compose.vue'));
const props = defineProps<{ draftId?: string }>();
const user = ensureSignin();
const t = i18n.ts._article;
const router = useRouter();
const editor = useTemplateRef('editor');
const tab = ref<'drafts' | 'published'>('drafts');
const active = ref(true);
const expanded = ref(false);
const selection = () => props.draftId ? draftIdForKey(user.id, props.draftId) ?? props.draftId : undefined;
const selected = ref(selection());
const recoveries = ref<Awaited<ReturnType<typeof localArticles>>>([]);
const drafts = markRaw(new Paginator('notes/drafts/list', { limit: 20, params: { scheduled: false, isArticle: true } }));
const published = markRaw(new Paginator('users/notes', { limit: 20, params: { userId: user.id, withArticlesOnly: true } }));

function thumbnail(item: entities.Note | entities.NoteDraft) {
	const file = item.files?.find(f => f.id === item.article?.coverId);
	return file && !item.cw && !file.isSensitive && prefer.s.nsfw !== 'force' ? file.thumbnailUrl ?? file.url : null;
}

async function refreshLocal() {
	const local = await localArticles(user.id).catch(() => []);
	recoveries.value = local.filter(item => item.key !== selected.value && item.key !== props.draftId);
}

async function discardLocal(key: string) {
	if ((await os.confirm({ type: 'warning', text: t.discardLocal })).canceled) return;
	await del(recoveryKey(user.id, key));
	await refreshLocal();
}

async function write() {
	if (editor.value && !(await editor.value.leave())) return;
	router.push('/articles/:draftId', { params: { draftId: 'new-' + randomId(12) } });
}

function saved(draft: entities.NoteDraft) {
	selected.value = draft.id;
	recoveries.value = recoveries.value.filter(local => local.key !== props.draftId && local.key !== draft.id);
	const summary = { ...draft, text: draft.text?.slice(0, 640) ?? null, files: draft.files?.filter(file => file.id === draft.article?.coverId) };
	if (drafts.items.value.some(item => item.id === draft.id)) drafts.updateItem(draft.id, () => summary);
	else drafts.prepend(summary);
}

async function discard(draft: entities.NoteDraft) {
	if ((await os.confirm({ type: 'warning', text: t.removeDraft })).canceled) return;
	try {
		await os.apiWithDialog('notes/drafts/delete', { draftId: draft.id, articleRevision: draft.articleRevision });
	} catch (err) {
		if (isDraftConflict(err)) await drafts.reload();
		return;
	}
	drafts.removeItem(draft.id);
	void refreshLocal();
}

function back() {
	router.replace('/articles');
}

onMounted(refreshLocal);
onDeactivated(() => {
	active.value = false;
});
onActivated(() => {
	if (!active.value) {
		active.value = true;
		selected.value = selection();
		void refreshLocal();
		if (tab.value === 'drafts') void drafts.reload();
		else void published.reload();
	}
});

definePage(() => ({ title: t.name, icon: 'ti ti-article' }));
</script>

<style lang="scss" module>
.page {
	container-type: inline-size;
	margin-inline: auto;
	max-width: 1120px;
	min-height: calc(100dvh - var(--MI-stickyTop, 0px));
	background: var(--MI_THEME-panel);
}

.columns {
	display: grid;
	grid-template-columns: minmax(300px, 38%) minmax(0, 1fr);
	align-items: start;
	min-height: inherit;
}

.list {
	position: sticky;
	top: var(--MI-stickyTop, 0px);
	max-height: calc(100dvh - var(--MI-stickyTop, 0px));
	overflow-y: auto;
	scrollbar-width: thin;
}

.main {
	min-width: 0;
	min-height: inherit;
	border-inline-start: 1px solid var(--MI_THEME-divider);
}

.controls, .row, .entry, .filter, .write {
	display: flex;
	align-items: center;
}

.controls {
	justify-content: space-between;
	position: sticky;
	top: 0;
	z-index: 1;
	min-height: 52px;
	gap: 6px;
	flex-wrap: wrap;
	padding-inline: 16px;
	border-bottom: 1px solid var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);
}

.filter {
	padding: 3px;
	background: var(--MI_THEME-bg);
	border-radius: 99px;
	font-size: 0.9em;

	button {
		padding: 7px 12px;
		border-radius: inherit;
		font-weight: 600;
		white-space: nowrap;
		&:hover { color: var(--MI_THEME-accent); }
		&[aria-pressed=true] {
			color: var(--MI_THEME-accent);
			background: var(--MI_THEME-panel);
			box-shadow: 0 1px 4px var(--MI_THEME-shadow);
		}
	}
}

.write {
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
	padding: 9px 14px;
	font-size: 0.95em;
	font-weight: bold;
	border-radius: 999px;
	gap: 6px;
	&:hover { filter: brightness(1.08); }
}

.empty, .quota {
	padding: 24px 12px;
	text-align: center;
	opacity: 0.65;
	font-size: 0.9em;
}

.quota { font-size: 0.8em; }

.row {
	border-bottom: 1px solid var(--MI_THEME-divider);
	&:hover { background: var(--MI_THEME-panelHighlight); }
	&.selected { background: var(--MI_THEME-accentedBg); box-shadow: inset -3px 0 var(--MI_THEME-accent); }
}

.entry {
	padding: 18px 8px 18px 18px;
	flex: 1;
	min-width: 0;
	gap: 12px;
	text-decoration: none !important;
}

.rowText {
	flex: 1;
	min-width: 0;
	display: grid;
	gap: 6px;
	overflow-wrap: anywhere;

	strong, .snippet {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		overflow: hidden;
	}
}

.snippet { white-space: normal; opacity: 0.75; font-size: 0.93em; }
.meta { font-size: 0.8em; opacity: 0.65; }
.thumbnail { width: 68px; height: 60px; border-radius: 8px; overflow: hidden; }
.delete {
	flex: none;
	height: 44px;
	width: 44px;
	opacity: 0.65;
	&:hover { color: var(--MI_THEME-accent); opacity: 1; }
}

.prompt {
	display: flex;
	flex-direction: column;
	justify-content: center;
	align-items: flex-start;
	max-width: 340px;
	margin: auto;
	padding: 36px;
	min-height: 54dvh;

	> i { font-size: 2.4em; color: var(--MI_THEME-accent); }
	h2 { margin: 18px 0 24px; font-size: 1.8em; letter-spacing: -0.02em; }
}

.focus {
	display: block;
	.list { display: none; }
	.main { border: none; max-width: 880px; margin-inline: auto; }
}

@container (max-width: 819px) {
	.columns { display: block; }
	.main { display: none; }
	.list { position: static; max-height: none; overflow: visible; }
	.controls { top: var(--MI-stickyTop, 0px); }
	.writing {
		.list { display: none; }
		.main { display: block; border: none; }
	}
}
</style>
