<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<Teleport to="body" :disabled="!focused">
	<div ref="scroller" class="_pageScrollable" :class="[$style.page, { [$style.focused]: focused }]" @scroll.passive="updateProgress" @keydown.esc="exitFocus">
		<header ref="header" :class="[$style.header, '_campWindowHeader']" data-camp-window-drag :style="{ paddingRight: inset + 'px' }">
			<template v-if="focused">
				<div :class="$style.progress" :style="{ transform: 'scaleX(' + progress + ')' }"></div>
				<button ref="close" v-tooltip="t.leaveReader" type="button" class="_button" :class="$style.tool" :aria-label="t.leaveReader" @click="exitFocus"><i class="ti ti-x"></i></button>
				<button v-tooltip="bookmarkLabel" type="button" class="_button" :class="[$style.tool, { [$style.on]: favorited }]" :disabled="savingFavorite" :aria-label="bookmarkLabel" :aria-pressed="favorited" @click="toggleFavorite()">
					<i :class="favorited ? 'ti ti-bookmark-filled' : 'ti ti-bookmark'"></i>
				</button>
			</template>
			<template v-else>
				<button type="button" class="_button" :class="$style.tool" :aria-label="i18n.ts.goBack" @click="goBack(router)"><i class="ti ti-arrow-left"></i></button>
				<button type="button" class="_button" :class="$style.caption" @click="scroller?.scrollTo({ top: 0, behavior: prefer.s.animation ? 'smooth' : 'auto' })">{{ t.name }}</button>
				<button ref="expand" v-tooltip="t.enterReader" type="button" class="_button" :class="$style.tool" :aria-label="t.enterReader" @click="enterFocus"><i class="ti ti-arrows-diagonal"></i></button>
			</template>
		</header>
		<div ref="column" :class="$style.column">
			<MkNoteDetailed :note="note" :initialTab="initialTab" :focused="focused">
				<template #articleTools>
					<div :class="$style.tools">
						<button v-tooltip="bookmarkLabel" type="button" class="_button" :class="[$style.tool, { [$style.on]: favorited }]" :disabled="savingFavorite" :aria-pressed="favorited" :aria-label="bookmarkLabel" @click="toggleFavorite()">
							<i :class="favorited ? 'ti ti-bookmark-filled' : 'ti ti-bookmark'"></i>
						</button>
						<button v-tooltip="i18n.ts.share" type="button" class="_button" :class="$style.tool" :aria-label="i18n.ts.share" @click="share"><i class="ti ti-upload"></i></button>
					</div>
				</template>
			</MkNoteDetailed>
			<slot v-if="!focused"></slot>
		</div>
	</div>
</Teleport>
</template>

<script lang="ts" setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import type { entities } from 'misskey-js';
import MkNoteDetailed from '@/components/MkNoteDetailed.vue';
import { useDesktopControlsInset } from '@/composables/use-desktop-controls-inset.js';
import { useScrollPositionKeeper } from '@/composables/use-scroll-position-keeper.js';
import { getAppearNote } from '@/utility/get-appear-note.js';
import { goBack, useRouter } from '@/router.js';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import { useArticleActions } from './use-article-actions.js';

const props = defineProps<{
	note: entities.Note;
	initialTab?: 'replies' | 'renotes' | 'reactions';
}>();
const router = useRouter();
const t = i18n.ts._article;
const scroller = useTemplateRef('scroller');
const header = useTemplateRef('header');
const column = useTemplateRef('column');
const close = useTemplateRef('close');
const expand = useTemplateRef('expand');
const inset = useDesktopControlsInset(header);
const progress = ref(0);
const { favorited, savingFavorite, toggleFavorite, share } = useArticleActions(getAppearNote(props.note) ?? props.note);
const bookmarkLabel = computed(() => favorited.value ? i18n.ts.unfavorite : i18n.ts.favorite);
const path = router.getCurrentFullPath().split('#')[0];
const focused = computed(() => router.currentRef.value._parsedRoute.fullPath === path + '#read');
let openedHere = false;
let resize: ResizeObserver | undefined;

useScrollPositionKeeper(scroller);

function enterFocus() {
	openedHere = true;
	router.pushByPath(path + '#read');
}

function exitFocus() {
	if (!focused.value) return;
	if (openedHere) goBack(router);
	else router.replaceByPath(path);
}

function updateProgress() {
	const el = scroller.value;
	if (!el || !focused.value) return;
	const range = el.scrollHeight - el.clientHeight;
	const loaded = Number(column.value?.querySelector<HTMLElement>('[data-article-loaded]')?.dataset.articleLoaded ?? 1);
	progress.value = range > 0 ? Math.max(0, Math.min(1, el.scrollTop / range)) * loaded : loaded;
}

function readingAnchor(el: HTMLElement) {
	if (el.scrollTop <= 60) return null;
	const paragraphs = el.querySelectorAll<HTMLElement>('[data-article-paragraph]');
	const bounds = el.getBoundingClientRect();
	const y = bounds.top + 96;

	// A gap between paragraphs belongs to the next paragraph.
	let low = 0;
	let high = paragraphs.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (paragraphs[mid].getBoundingClientRect().bottom < y) low = mid + 1;
		else high = mid;
	}

	const paragraph = paragraphs[low];
	if (!paragraph) return null;
	const rect = paragraph.getBoundingClientRect();
	if (rect.top >= bounds.bottom) return null;
	const fraction = rect.height > bounds.height ? Math.max(0, (y - rect.top) / rect.height) : 0;
	return { paragraph, fraction, offset: rect.top + fraction * rect.height - bounds.top };
}

// Preserve the paragraph under the reader's eyes across the width and header changes.
watch(focused, async value => {
	const el = scroller.value;
	if (!el) return;
	const anchor = readingAnchor(el);
	const previous = el.scrollTop;
	await nextTick();
	if (!el.isConnected) return;
	if (anchor?.paragraph.isConnected) {
		const rect = anchor.paragraph.getBoundingClientRect();
		el.scrollTop += rect.top + anchor.fraction * rect.height - el.getBoundingClientRect().top - anchor.offset;
	} else {
		el.scrollTop = previous;
	}
	(value ? close : expand).value?.focus({ preventScroll: true });
	updateProgress();
});

onMounted(() => {
	resize = new ResizeObserver(updateProgress);
	if (column.value) resize.observe(column.value);
	if (scroller.value) resize.observe(scroller.value);
	if (focused.value) close.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => resize?.disconnect());
</script>

<style lang="scss" module>
.page {
	--reader-width: 600px;
	--MI-stickyTop: 53px;
	background: var(--MI_THEME-panel);
}

.column, .header {
	margin-inline: auto;
	width: min(100%, var(--reader-width));
	box-sizing: border-box;
	border-inline: 1px solid var(--MI_THEME-divider);
}

.column {
	min-height: calc(100% - 53px);
}

.header {
	position: sticky;
	top: 0;
	z-index: 3;
	display: flex;
	height: 53px;
	align-items: center;
	background: color-mix(in srgb, var(--MI_THEME-panel) 88%, transparent);
	backdrop-filter: blur(12px);
}

.caption {
	flex: 1;
	font-weight: 700;
	font-size: 17px;
	height: 100%;
}

.tools { display: flex; align-items: center; }

.tool {
	display: inline-grid;
	place-items: center;
	width: 36px;
	height: 36px;
	font-size: 18px;
	border-radius: 50%;
	flex: none;
	&:hover, &:focus-visible { color: var(--MI_THEME-accent); background: var(--MI_THEME-accentedBg); }
}

.on { color: var(--MI_THEME-accent); }
.header .tool { margin-inline: 8px; }

.focused {
	--reader-width: 632px;
	position: fixed;
	inset: 0;
	z-index: 100000;
	.header {
		height: 56px;
		width: 100%;
		border: 0;
		padding-inline-start: 12px;
	}
	.header .tool { margin-inline: 2px; }
	.column { border: 0; padding-bottom: 48px; }
}

.progress {
	position: absolute;
	inset: 0 0 auto;
	height: 2px;
	background: var(--MI_THEME-accent);
	transform-origin: left;
}

@container (max-width: 600px) {
	.column, .header { border: 0; }
}
</style>
