<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<section :class="$style.root" :aria-label="t.sharePreview">
	<div :class="[$style.preview, { [$style.profile]: target.kind === 'profile' }]">
		<Transition :name="prefer.s.animation ? 'fade' : ''" mode="out-in">
			<img v-if="image" :key="image" :src="image" :alt="alt" :class="{ [$style.rotated]: rotated }"/>
			<div v-else-if="error" :class="$style.notice" role="status">
				<i class="ti ti-link"></i>
				<span>{{ error }}</span>
				<button type="button" class="_textButton" @click="reload++">{{ i18n.ts.retry }}</button>
			</div>
			<div v-else :class="$style.notice" role="status">{{ i18n.ts.loading }}</div>
		</Transition>
		<slot name="controls"></slot>
	</div>
	<MkShareActions :data="data" :image="image" :verifiedImage="verifiedImage" :articleShareId="target.kind === 'article' ? target.articleId : undefined" @compose="emit('compose')"/>
</section>
</template>

<script lang="ts" setup>
import { computed, ref, shallowRef, watch } from 'vue';
import type { ShareTarget } from '@/utility/share.js';
import type { SharePoster } from '@/utility/share-poster.js';
import MkShareActions from '@/components/MkShareActions.vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import { renderSharePoster } from '@/utility/share-poster.js';
import { publicPreview, shareLink } from '@/utility/share-preview.js';

const props = defineProps<{ target: ShareTarget; rotated?: boolean }>();
const emit = defineEmits<{ (ev: 'compose'): void }>();
const t = i18n.ts._gameProfile;
const reload = ref(0);
const image = ref('');
const error = ref('');
const preview = shallowRef<{ model: SharePoster; blob: Blob; signal: AbortSignal }>();
const data = computed(() => {
	const target = props.target;
	const url = shareLink(target);
	if (target.kind === 'profile') {
		return { title: i18n.tsx._qr.shareTitle({ name: target.title, acct: target.author }), text: i18n.ts._qr.shareText, url };
	}
	if (target.kind === 'link') return { title: target.title, text: target.text, url };
	// Native share and the composer can outlive the preview. Share a URL, never a snapshot of the post body.
	return { title: i18n.ts._aboutCamp.name, url };
});
const alt = computed(() => {
	const model = preview.value?.model;
	const card = model?.gameProfile;
	const view = card?.view;
	return [t.sharePreview, model?.title, model?.author, model?.text, card && t.title,
		card && !view && (card.failed ? t.failed : t.unavailable), view?.region, view?.nickname, view?.level != null && 'Lv.' + view.level,
		view?.appellation, view?.description].filter(Boolean).join(' · ');
});

watch([() => props.target, reload], async ([target], _, onCleanup) => {
	const controller = new AbortController();
	const signal = controller.signal;
	onCleanup(() => {
		controller.abort();
		if (image.value) URL.revokeObjectURL(image.value);
		image.value = '';
		preview.value = undefined;
	});
	error.value = '';
	const model = await publicPreview(target, signal).catch(() => null);
	if (signal.aborted) return;
	if (!model) {
		error.value = i18n.ts._qr.linkOnly;
		return;
	}
	try {
		const blob = await renderSharePoster(model);
		if (signal.aborted) return;
		preview.value = { model, blob, signal };
		image.value = URL.createObjectURL(blob);
	} catch {
		if (!signal.aborted) error.value = t.posterError;
	}
}, { immediate: true });

async function verifiedImage(): Promise<Blob> {
	const current = preview.value;
	if (!current) throw new Error('No preview');
	const latest = await publicPreview(props.target, current.signal).catch(() => null);
	if (current.signal.aborted) throw new Error('Preview closed');
	if (!latest || JSON.stringify(latest) !== JSON.stringify(current.model)) {
		reload.value++;
		throw new Error('Preview changed');
	}
	return current.blob;
}
</script>

<style lang="scss" module>
.root {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 16px;
}

.preview {
	position: relative;
	display: grid;
	place-items: center;

	> img {
		display: block;
		max-width: 100%;
		max-height: clamp(180px, calc(100dvh - 310px), 55dvh);
		border-radius: 18px;
		box-shadow: 0 5px 20px var(--MI_THEME-shadow);

		@media (prefers-reduced-motion: no-preference) {
			transition: rotate .28s ease;
		}
	}

	&.profile > img {
		width: min(100%, 344px);
		max-height: none;
	}

	.rotated { rotate: 180deg; }
}

.notice {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	text-align: center;
	gap: 10px;
	padding: 24px;
	min-height: 116px;
	background: var(--MI_THEME-bg);
	border-radius: var(--MI-radius);
	line-height: 1.6;
	width: 100%;
	box-sizing: border-box;

	i { font-size: 1.5em; color: var(--MI_THEME-accent); }
}
</style>
