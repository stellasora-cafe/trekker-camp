<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<section :class="$style.sharing">
	<b>{{ t.sharePreview }}</b>
	<p v-if="loading" role="status">{{ i18n.ts.loading }}</p>
	<p v-else-if="failed" role="alert">{{ t.failed }} <button class="_textButton" @click="reload++">{{ i18n.ts.retry }}</button></p>
	<p v-else-if="!card">{{ owner ? t.sharePrivate : t.unavailable }} <button v-if="owner" class="_textButton" @click="emit('settings')">{{ t.privacy }}</button></p>
	<template v-else>
		<p>{{ t.shareHint }}</p>
		<label v-if="card.uid"><input v-model="mask" type="checkbox"/> {{ t.maskUid }}</label>
		<div :class="$style.preview">
			<img v-if="image" :src="image" :alt="t.sharePreview"/>
			<span v-else role="status">{{ posterError ? t.posterError : i18n.ts.loading }}</span>
		</div>
		<MkShareActions :data="{ title: shareTitle, url: link }" :image="image" :verifiedImage="verifiedImage"/>
	</template>
</section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { url } from '@@/js/config.js';
import { getArtwork, portrait } from './game-profile.js';
import { renderPoster } from './game-profile-poster.js';
import type { Artwork, Card } from './game-profile.js';
import { i18n } from '@/i18n.js';
import MkShareActions from '@/components/MkShareActions.vue';
import { misskeyApi } from '@/utility/misskey-api.js';

const props = defineProps<{ userId: string; cardId: string; owner: boolean }>();
const emit = defineEmits<{ (e: 'settings'): void }>();
const t = i18n.ts._gameProfile;
const shareTitle = i18n.ts._aboutCamp.name + ' · ' + t.title;
const card = shallowRef<Card>();
const art = shallowRef<Artwork>({});
const loading = ref(false);
const failed = ref(false);
const reload = ref(0);
const mask = ref(true);
const image = ref('');
const previewBlob = shallowRef<Blob>();
const posterError = ref(false);
const link = computed(() => url + '/game-profile/' + encodeURIComponent(props.userId) + '/' + encodeURIComponent(props.cardId));

async function publicCard(signal?: AbortSignal) {
	const { profiles } = await misskeyApi('game-profiles/show', {
		userId: props.userId, cardId: props.cardId, audience: 'public', summary: true,
	}, null, signal, 'network-only');
	// Fail closed if a server ever returns a management view for an anonymous request.
	return profiles.find(c => c.active && c.id === props.cardId && c.visibility == null && c.revision == null);
}

watch([() => props.userId, () => props.cardId, reload], async (_, __, onCleanup) => {
	const controller = new AbortController();
	onCleanup(() => controller.abort());
	loading.value = true;
	failed.value = false;
	card.value = undefined;
	mask.value = true;
	try {
		const visible = await publicCard(controller.signal);
		if (!visible || controller.signal.aborted) return;
		const manifest = await getArtwork(visible.region, controller.signal).catch(() => ({}));
		if (controller.signal.aborted) return;
		art.value = manifest;
		card.value = visible;
	} catch {
		if (!controller.signal.aborted) failed.value = true;
	} finally {
		if (!controller.signal.aborted) loading.value = false;
	}
}, { immediate: true });

watch([card, mask], async ([view, hideUid], _, onCleanup) => {
	image.value = '';
	previewBlob.value = undefined;
	posterError.value = false;
	if (!view) return;
	let canceled = false;
	onCleanup(() => {
		canceled = true;
		if (image.value) URL.revokeObjectURL(image.value);
		image.value = '';
		previewBlob.value = undefined;
	});
	try {
		const blob = await renderPoster(portrait(view, art.value, hideUid));
		if (canceled) return;
		previewBlob.value = blob;
		image.value = URL.createObjectURL(blob);
	} catch {
		if (!canceled) posterError.value = true;
	}
});

async function verifiedImage() {
	const original = card.value;
	const blob = previewBlob.value;
	if (!original || !blob) throw new Error('No preview');
	const current = await publicCard();
	if (!current || blob !== previewBlob.value || JSON.stringify(portrait(current, art.value, mask.value)) !== JSON.stringify(portrait(original, art.value, mask.value))) {
		reload.value++;
		throw new Error('Preview changed');
	}
	return blob;
}
</script>

<style lang="scss" module>
.sharing {
	border-block-start: solid 1px var(--MI_THEME-divider);
	padding-top: var(--MI-margin);
	font-size: .9em;

	p, label { font-size: .92em; line-height: 1.6; }
}

.preview {
	margin-block: var(--MI-margin);
	text-align: center;

	> img {
		display: block;
		width: min(100%, 480px);
		margin: auto;
		border-radius: var(--MI-radius);
		box-shadow: 0 4px 16px var(--MI_THEME-shadow);
	}
}
</style>
