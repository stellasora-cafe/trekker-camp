<!--
SPDX-FileCopyrightText: trekker-camp contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<Teleport to="body">
	<MkModal ref="modal" preferType="dialog" @click="modal?.close()" @esc="modal?.close()" @closed="emit('closed')">
		<div role="dialog" aria-modal="true" :aria-label="d.preview" class="_popup" :class="$style.share">
			<header :class="$style.header">
				<strong>{{ d.preview }}</strong>
				<select v-if="pools.length > 1" v-model="all" :class="$style.scope" :aria-label="d.poolSelect">
					<option :value="false">{{ view.pool.name }}</option>
					<option :value="true">{{ d.allPools }}</option>
				</select>
				<button type="button" class="_button" :aria-label="i18n.ts.close" @click="modal?.close()"><i class="ti ti-x" aria-hidden="true"></i></button>
			</header>
			<div :class="$style.choices">
				<label><input v-model="album" type="checkbox" :disabled="!report.tiles.length"/> {{ view.stars === 5 ? labels.includeAlbum({ star }) : d.album }}</label>
				<label><input v-model="details" type="checkbox" :disabled="!report.rows.length"/> {{ labels.includeRows({ star, count: Math.min(report.rows.length, rowsPerPage) }) }}</label>
			</div>
			<p v-if="error" role="alert">{{ error }} <button class="_textButton" @click="changed ? emit('reload') : retry++">{{ i18n.ts.retry }}</button></p>
			<div v-else-if="image" :class="$style.preview" tabindex="0" role="region" :aria-label="d.preview + ' · ' + report.name">
				<img :src="image" :alt="d.preview + ' · ' + report.name + ' · ' + star"/>
			</div>
			<span v-else role="status">{{ i18n.ts.loading }}</span>
			<footer :class="$style.actions">
				<template v-if="pages > 1">
					<button class="_button" :aria-label="d.previous" :disabled="!page" @click="page--"><i class="ti ti-chevron-left" aria-hidden="true"></i></button>
					<span aria-live="polite">{{ page + 1 }} / {{ pages }}</span>
					<button class="_button" :aria-label="d.next" :disabled="page + 1 >= pages" @click="page++"><i class="ti ti-chevron-right" aria-hidden="true"></i></button>
				</template>
				<button class="_button" :class="$style.save" :disabled="!image || saving || !!error" @click="save">{{ d.saveImage }}</button>
			</footer>
		</div>
	</MkModal>
</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue';
import { pageCount, posterView, renderDrawCard, rowsPerPage } from './game-profile-draw-poster.js';
import type { DrawPool, DrawView } from './game-profile-draws.js';
import MkModal from '@/components/MkModal.vue';
import { i18n } from '@/i18n.js';
import { store } from '@/store.js';

const props = defineProps<{ view: DrawView; pools: DrawPool[]; verify: () => Promise<boolean> }>();
const emit = defineEmits<{ reload: []; closed: [] }>();
const modal = useTemplateRef('modal');
const t = i18n.ts._gameProfile;
const d = t.draws;
const labels = i18n.tsx._gameProfile.draws;
const star = computed(() => props.view.stars === 5 ? d.five : d.four);
const all = ref(false);
const report = computed(() => posterView(props.view, all.value ? props.pools : undefined));
const album = ref(false);
const details = ref(false);
const page = ref(0);
const pages = computed(() => pageCount(report.value, album.value, details.value));
const image = ref('');
const error = ref('');
const changed = ref(false);
const saving = ref(false);
const retry = ref(0);

watch([album, details, report], () => {
	page.value = 0;
});

watch([report, album, details, page, () => store.s.darkMode, retry], async ([view, tiles, rows, index, dark], _, onCleanup) => {
	if (changed.value) return;
	error.value = '';
	const controller = new AbortController();
	onCleanup(() => {
		controller.abort();
		if (image.value) URL.revokeObjectURL(image.value);
		image.value = '';
	});
	try {
		const blob = await renderDrawCard(view, tiles, rows, index, dark, controller.signal);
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
	box-sizing: border-box;
	width: min(100%, 542px);
	max-height: calc(100dvh - 64px);
	margin: auto;
	padding: 20px;
	display: flex;
	flex-direction: column;
	gap: 10px;
	overflow: auto;
	border-radius: 24px;
	background: var(--MI_THEME-panel);
	color: var(--MI_THEME-fg);
	font-size: 14px;
	line-height: 1.4;

	button:focus-visible, select:focus-visible, input:focus-visible, .preview:focus-visible {
		outline: 2px solid var(--MI_THEME-accent);
		outline-offset: 2px;
	}

	@media (max-width: 500px) {
		max-height: calc(100dvh - 32px);
		padding: 14px;
		gap: 8px;
		font-size: 13px;
	}
}

.header, .choices, .actions {
	display: flex;
	align-items: center;
	gap: 8px;
	flex: none;

	button {
		min-width: 34px;
		min-height: 34px;
		border-radius: 10px;
		&:hover { background: var(--MI_THEME-buttonHoverBg); }
	}
}

.header strong { margin-inline-end: auto; }
.header i { font-size: 18px; }

.scope {
	max-width: 45%;
	background: var(--MI_THEME-panel);
	color: inherit;
	font: inherit;
	border: 0;
	min-height: 32px;
	cursor: pointer;
}

.choices {
	flex-wrap: wrap;
	gap: 4px 10px;

	label {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 28px;
		cursor: pointer;
	}

	input {
		margin: 0;
		width: 17px;
		height: 17px;
		accent-color: var(--MI_THEME-fg);
	}
}

.preview {
	min-height: 100px;
	max-height: min(640px, max(100px, 100dvh - 252px));
	overflow: auto;
	overscroll-behavior: contain;
	scrollbar-gutter: stable;

	img {
		display: block;
		width: min(100%, 484px);
	}
}

.actions {
	flex-wrap: wrap;
	gap: 3px;
	font-variant-numeric: tabular-nums;

	.save {
		margin-inline-start: auto;
		padding: 6px 15px;
		background: var(--MI_THEME-fg);
		color: var(--MI_THEME-panel);
		font-weight: bold;
		&:hover { background: var(--MI_THEME-fg); opacity: .88; }
	}
}
</style>
