<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkA v-if="note?.article" :to="articlePath(note.id)" :class="[$style.card, { [$style.compact]: compact }]">
	<div v-if="cover && !note.cw" :class="$style.cover">
		<MkImgWithBlurhash :src="hidden ? null : cover.thumbnailUrl ?? cover.url" :alt="cover.comment ?? ''" :hash="cover.blurhash" :forceBlurhash="hidden" :class="$style.image"/>
		<i v-if="hidden" class="ti ti-eye-off" :class="$style.sensitive" :aria-label="i18n.ts.sensitive"></i>
	</div>
	<div :class="$style.content">
		<div :class="$style.meta">
			<i class="ti ti-article"></i> {{ i18n.ts._article.name }}
			<span>{{ i18n.tsx._article.length({ n: note.article.length.toLocaleString() }) }}</span>
		</div>
		<strong :class="$style.title">{{ note.cw ?? note.article.title }}</strong>
		<div v-if="!note.cw && note.text && note.text !== note.article.title" :class="$style.excerpt">{{ note.text }}</div>
		<div :class="$style.byline"><MkUserName :user="note.user"/><span v-if="note.editedAt" :title="lastEdited(note.editedAt)"> · {{ i18n.ts._noteEdit.edited }}</span></div>
		<span :class="$style.read">{{ i18n.ts._article.read }} <i class="ti ti-arrow-right"></i></span>
	</div>
</MkA>
<MkA v-else-if="articleId" :to="articlePath(articleId)" :class="[$style.card, $style.content]">
	<i class="ti ti-article"></i> {{ failed ? i18n.ts._article.missingArticle : i18n.ts._article.name }}
</MkA>
</template>

<script lang="ts" setup>
import { computed, ref, shallowRef, watch } from 'vue';
import { articlePath } from '@/utility/article-link.js';
import { lastEdited } from '@/utility/note-edit.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { useGlobalEvent } from '@/events.js';
import type { entities } from 'misskey-js';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';

const props = defineProps<{ note?: entities.Note; articleId?: string; compact?: boolean }>();
const fetched = shallowRef<entities.Note>();
const note = computed(() => props.note ?? fetched.value);
const failed = ref(false);
const cover = computed(() => note.value?.files?.find(file => file.id === note.value?.article?.coverId));

let request = 0;

async function load() {
	const generation = ++request;
	fetched.value = undefined;
	failed.value = false;
	if (!props.articleId || props.note) return;
	try {
		const result = await misskeyApi('articles/show', { articleId: props.articleId });
		if (generation === request) fetched.value = result;
	} catch {
		if (generation === request) failed.value = true;
	}
}

watch(() => props.articleId, load, { immediate: true });
useGlobalEvent('articleUpdated', id => {
	if (id === props.articleId) void load();
});
const hidden = computed(() => prefer.s.nsfw !== 'ignore' && (prefer.s.nsfw !== 'respect' || cover.value?.isSensitive === true));
</script>

<style lang="scss" module>
.card {
	display: block;
	overflow: hidden;
	margin-block: 8px;
	color: var(--MI_THEME-fg);
	text-decoration: none !important;
	border-radius: var(--MI-radius);
	border: 1px solid var(--MI_THEME-divider);
	white-space: normal;
	overflow-wrap: anywhere;

	&:hover, &:focus-visible {
		border-color: var(--MI_THEME-accent);
		background: var(--MI_THEME-panelHighlight);
	}
}

.compact {
	display: flex;
	align-items: center;

	.cover { flex: 0 0 88px; align-self: stretch; aspect-ratio: auto; }
	.content { flex: 1; min-width: 0; padding: 10px 12px; }
	.title { font-size: 1em; margin: 4px 0; }
	.excerpt, .read { display: none; }
}

.cover {
	position: relative;
	aspect-ratio: 5 / 2;
	background: var(--MI_THEME-bg);
}

.image {
	position: absolute !important;
	inset: 0;
	width: 100%;
	height: 100%;
}

.sensitive {
	position: absolute;
	inset: 50% auto auto 50%;
	transform: translate(-50%, -50%);
	padding: 8px;
	border-radius: 50%;
	background: var(--MI_THEME-panel);
}

.content {
	padding: 14px 18px 16px;
}

.byline {
	margin-top: 6px;
	color: var(--MI_THEME-fgTransparent);
	font-size: 0.86em;
}

.title, .excerpt {
	display: -webkit-box;
	-webkit-line-clamp: 2;
	-webkit-box-orient: vertical;
	overflow: hidden;
}

.title {
	margin: 6px 0;
	font-size: 1.24em;
	line-height: 1.42;
}

.excerpt {
	line-height: 1.6;
	opacity: 0.8;
}

.meta, .read {
	display: flex;
	align-items: center;
	gap: 5px;
	font-size: 0.86em;
}

.meta {
	opacity: 0.72;
	> span { margin-inline-start: auto; }
}

.read {
	margin-top: 10px;
	color: var(--MI_THEME-accent);
	font-weight: bold;
}
</style>
