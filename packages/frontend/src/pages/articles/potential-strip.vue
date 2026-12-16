<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.group">
	<div ref="grid" :class="[$style.strip, $style[row.size], { [$style.animated]: animated }]" @dragover="previewMove" @drop="dropCards">
		<button
			v-for="(card, index) in row.cards" :key="index" type="button" class="_button" :data-potential-index="index"
			:class="[$style.card, { [$style.placeholder]: placeholder === index }]" :draggable="sortable"
			:style="{ transform: shifts[index] }" :title="editable ? t.doubleClick : t.detail"
			@dragstart="sortable && startDrag($event, index)" @dragend="clearDrag"
			@click="select(index, $event)" @dblclick.prevent="editable && emit('edit', index)"
		>
			<PotentialTile :card="card" :entry="lookup(card.id)"/>
		</button>
	</div>
	<div v-if="failed && needsCatalog()" :class="$style.hint" role="status">
		{{ t.unavailable }}
		<button type="button" class="_textButton" @click="retry">{{ i18n.ts.retry }}</button>
	</div>
	<div v-if="editable" :class="$style.hint">
		<span>{{ t.doubleClick }}</span>
		<button type="button" class="_textButton" :aria-label="t.edit" @click="emit('edit')"><i class="ti ti-pencil"></i> {{ t.edit }}</button>
	</div>
	<MkModalWindow
		v-if="current && text" ref="dialog" :width="460" :height="554"
		@close="close" @click="close" @esc="close" @closed="detail = null"
	>
		<template #header>{{ t.detail }}</template>
		<div :class="$style.detail">
			<div :class="$style.large"><PotentialTile :card="current" :entry="entry"/></div>
			<div :class="$style.meta">{{ [text.character, current.levelText, entry?.categoryLabel, text.customCard ? t.creatorMade : text.customized ? t.customized : null].filter(Boolean).join(' · ') }}</div>
			<strong>{{ text.name || t.blank }}</strong>
			<p v-if="text.brief">{{ text.brief }}</p>
			<p v-if="text.full && text.full !== text.brief">{{ text.full }}</p>
			<p v-if="!text.customCard && !entry && !text.full">{{ t.unavailable }}</p>
		</div>
	</MkModalWindow>
</div>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, ref, useTemplateRef } from 'vue';
import { i18n } from '@/i18n.js';
import { usePotentialCatalog } from './potential-catalog.js';
import { usePotentialSort } from './potential-sort.js';
import { potentialText } from './potential.js';
import type { PotentialRow } from './potential.js';
import PotentialTile from './potential-tile.vue';

const MkModalWindow = defineAsyncComponent(() => import('@/components/MkModalWindow.vue'));
const props = defineProps<{ row: PotentialRow; editable?: boolean }>();
const emit = defineEmits<{
	(ev: 'edit', index?: number): void;
	(ev: 'reorder', row: PotentialRow): void;
}>();
const t = i18n.ts._potential;
const needsCatalog = () => props.row.cards.some(card => typeof card.id === 'number');
const { lookup, failed, retry } = usePotentialCatalog(needsCatalog);
const dialog = useTemplateRef('dialog');
const grid = useTemplateRef('grid');
const sortable = computed(() => props.editable && props.row.cards.length > 1);
const { animated, placeholder, shifts, startDrag, clearDrag, previewMove, dropCards } = usePotentialSort(grid, (from, to) => {
	const cards = props.row.cards.slice();
	cards.splice(to, 0, ...cards.splice(from, 1));
	emit('reorder', { ...props.row, cards });
});
const detail = ref<number | null>(null);
const current = computed(() => detail.value == null ? null : props.row.cards[detail.value]);
const entry = computed(() => current.value ? lookup(current.value.id) : undefined);
const text = computed(() => current.value ? potentialText(current.value, entry.value) : null);

function select(index: number, event: MouseEvent) {
	if (!props.editable) detail.value = index;
	else if (event.detail === 0 || window.matchMedia('(pointer: coarse)').matches) emit('edit', index);
}

function close() {
	dialog.value?.close();
}
</script>

<style lang="scss" module>
.group {
	display: block;
	width: 100%;
	margin: 16px 0;
	white-space: normal;
	user-select: none;
}

.strip {
	position: relative;
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--card-min)), 1fr));
	gap: 8px;
	padding: 4px 0 8px;
}

.s { --card-min: 82px; }
.m { --card-min: 144px; }
.l { --card-min: 192px; }

.card {
	justify-self: center;
	width: 100%;
	max-width: calc(var(--card-min) * 1.35);
	min-width: 0;
	border-radius: 6px;

	&[draggable=true] { cursor: grab; }
	&:hover, &:focus-visible { outline: 2px solid var(--MI_THEME-accent); }

	&.placeholder {
		outline: 2px dashed var(--MI_THEME-accent);
		background: var(--MI_THEME-accentedBg);
		> * { opacity: 0.3; }
	}
}

@media (prefers-reduced-motion: no-preference) {
	.animated .card:not(.placeholder) { transition: transform 180ms cubic-bezier(0.2, 0, 0, 1); }
}

.hint {
	display: flex;
	align-items: center;
	justify-content: space-between;
	flex-wrap: wrap;
	gap: 8px;
	font-size: 13px;
	color: color-mix(in srgb, var(--MI_THEME-fg) 75%, transparent);

	button { color: var(--MI_THEME-accent); }
}

.detail {
	padding: 18px 24px;
	text-align: center;
	line-height: 1.65;
	overflow-wrap: anywhere;

	strong { font-size: 18px; }
	p { margin: 12px 0; text-align: start; white-space: pre-wrap; }
}

.large { width: 158px; margin: 0 auto 12px; }
.meta { font-size: 13px; opacity: 0.8; }
</style>
