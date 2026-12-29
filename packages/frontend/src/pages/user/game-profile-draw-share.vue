<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<section :class="$style.share" :aria-label="t.sharePreview">
	<strong>{{ t.sharePreview }} · {{ view.pool.name }} · {{ view.stars }}★</strong>
	<div :class="$style.choices">
		<label><input v-model="album" type="checkbox" :disabled="!view.tiles.length"/> {{ d.album }}</label>
		<label><input v-model="details" type="checkbox"/> {{ d.intervals }}</label>
	</div>
	<span>{{ d.localOnly }}</span>
	<template v-if="pages > 1">
		<small>{{ d.pageHint }}</small>
		<div :class="$style.choices">
			<button class="_button" :disabled="!page" @click="page--">{{ d.previous }}</button>
			<span aria-live="polite">{{ page + 1 }} / {{ pages }}</span>
			<button class="_button" :disabled="page + 1 >= pages" @click="page++">{{ d.next }}</button>
		</div>
	</template>
	<p v-if="error" role="alert">{{ error }} <button class="_textButton" @click="changed ? emit('reload') : retry++">{{ i18n.ts.retry }}</button></p>
	<div v-else-if="image" :class="$style.preview" tabindex="0" role="region" :aria-label="t.sharePreview + ' · ' + view.pool.name">
		<img :src="image" :alt="t.sharePreview + ' · ' + view.pool.name + ' · ' + view.stars + '★'"/>
	</div>
	<span v-else role="status">{{ i18n.ts.loading }}</span>
	<button class="_button" :class="$style.save" :disabled="!image || saving || !!error" @click="save">
		<i class="ti ti-download" aria-hidden="true"></i> {{ d.saveImage }}
	</button>
</section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { pageCount, renderDrawCard } from './game-profile-draw-poster.js';
import type { DrawView } from './game-profile-draws.js';
import { i18n } from '@/i18n.js';

const props = defineProps<{ view: DrawView; verify: () => Promise<boolean> }>();
const emit = defineEmits<{ reload: [] }>();
const t = i18n.ts._gameProfile;
const d = t.draws;
const album = ref(true);
const details = ref(false);
const page = ref(0);
const pages = computed(() => pageCount(props.view, album.value, details.value));
const image = ref('');
const error = ref('');
const changed = ref(false);
const saving = ref(false);
const retry = ref(0);

watch([album, details, () => props.view], () => {
	page.value = 0;
});

watch([() => props.view, album, details, page, retry], async ([view, tiles, rows, index], _, onCleanup) => {
	if (changed.value) return;
	error.value = '';
	const controller = new AbortController();
	onCleanup(() => {
		controller.abort();
		if (image.value) URL.revokeObjectURL(image.value);
		image.value = '';
	});
	try {
		const blob = await renderDrawCard(view, tiles, rows, index, controller.signal);
		if (!controller.signal.aborted) image.value = URL.createObjectURL(blob);
	} catch {
		if (!controller.signal.aborted) error.value = d.failed;
	}
}, { immediate: true });

async function save() {
	const url = image.value;
	if (!url || saving.value) return;
	saving.value = true;
	try {
		const valid = await props.verify();
		if (url !== image.value) return;
		if (!valid) {
			changed.value = true;
			error.value = t.changed;
			return;
		}
		const link = window.document.createElement('a');
		link.href = url;
		link.download = 'trekker-camp-' + props.view.stars + '-' + (page.value + 1) + '.png';
		link.click();
	} catch {
		if (url === image.value) error.value = t.failed;
	} finally {
		saving.value = false;
	}
}
</script>

<style lang="scss" module>
.share {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 10px;
	line-height: 1.6;
}

.choices {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 12px;

	label, button {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		min-height: 36px;
		cursor: pointer;
	}

	button { color: var(--MI_THEME-link); }
}

.preview {
	max-height: 58vh;
	overflow: auto;
	border-radius: var(--MI-radius);
	background: var(--MI_THEME-buttonBg);

	img {
		display: block;
		width: min(100%, 480px);
		margin-inline: auto;
	}
}

.save {
	background: var(--MI_THEME-fg);
	color: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
	padding: 12px;
	font-weight: bold;
}
</style>
