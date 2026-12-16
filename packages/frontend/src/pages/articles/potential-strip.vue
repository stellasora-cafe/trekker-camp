<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.group">
	<div :class="$style.viewport">
		<div ref="strip" :class="[$style.strip, $style[row.size]]" @scroll.passive="updateArrows">
			<button
				v-for="(card, index) in row.cards" :key="index" type="button" class="_button" :class="$style.card" :data-potential-index="index"
				:title="editable ? t.doubleClick : t.detail"
				@click="select(index, $event)" @dblclick.prevent="editable && emit('edit', index)"
			>
				<PotentialTile :card="card" :entry="catalog?.get(card.id)"/>
			</button>
		</div>
		<button v-if="left" class="_button" type="button" :class="[$style.arrow, $style.prev]" :aria-label="t.previous" @click="scroll(-1)"><i class="ti ti-chevron-left"></i></button>
		<button v-if="right" class="_button" type="button" :class="[$style.arrow, $style.next]" :aria-label="t.next" @click="scroll(1)"><i class="ti ti-chevron-right"></i></button>
	</div>
	<div v-if="failed" :class="$style.hint" role="status">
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
			<div :class="$style.meta">{{ [text.character, entry?.categoryLabel, text.customized ? t.customized : null].filter(Boolean).join(' · ') }}</div>
			<strong>{{ text.name }}</strong>
			<p v-if="text.brief">{{ text.brief }}</p>
			<p v-if="text.full && text.full !== text.brief">{{ text.full }}</p>
			<p v-if="!entry && !text.full">{{ t.unavailable }}</p>
		</div>
	</MkModalWindow>
</div>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import { usePotentialCatalog } from './potential-catalog.js';
import { potentialText } from './potential.js';
import type { PotentialRow } from './potential.js';
import PotentialTile from './potential-tile.vue';

const MkModalWindow = defineAsyncComponent(() => import('@/components/MkModalWindow.vue'));
const props = defineProps<{ row: PotentialRow; editable?: boolean }>();
const emit = defineEmits<{ (ev: 'edit', index?: number): void }>();
const t = i18n.ts._potential;
const { catalog, failed, retry } = usePotentialCatalog();
const strip = useTemplateRef('strip');
const dialog = useTemplateRef('dialog');
const left = ref(false);
const right = ref(false);
const detail = ref<number | null>(null);
const current = computed(() => detail.value == null ? null : props.row.cards[detail.value]);
const entry = computed(() => current.value ? catalog.value?.get(current.value.id) : undefined);
const text = computed(() => current.value ? potentialText(current.value, entry.value) : null);
let observer: ResizeObserver | undefined;

function select(index: number, event: MouseEvent) {
	if (!props.editable) detail.value = index;
	else if (event.detail === 0 || window.matchMedia('(pointer: coarse)').matches) emit('edit', index);
}

function close() {
	dialog.value?.close();
}

function updateArrows() {
	const el = strip.value;
	if (!el) return;
	left.value = el.scrollLeft > 1;
	right.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
}

function scroll(direction: number) {
	const el = strip.value;
	if (!el || el.children.length < 2) return;
	const step = el.children[1].getBoundingClientRect().left - el.children[0].getBoundingClientRect().left;
	el.scrollBy({ left: step * direction, behavior: prefer.s.animation ? 'smooth' : 'auto' });
}

watch(() => props.row.cards.length, updateArrows, { flush: 'post' });

onMounted(() => {
	if (!strip.value) return;
	observer = new ResizeObserver(updateArrows);
	observer.observe(strip.value);
	if (strip.value.firstElementChild) observer.observe(strip.value.firstElementChild);
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<style lang="scss" module>
.group {
	display: block;
	width: 100%;
	margin: 16px 0;
	white-space: normal;
	user-select: none;
}

.viewport { position: relative; }

.strip {
	display: flex;
	flex-wrap: nowrap;
	gap: 8px;
	padding: 4px 2px 8px;
	overflow-x: auto;
	scrollbar-width: thin;
	scroll-snap-type: x mandatory;
	overscroll-behavior-x: contain;
	scroll-padding-inline: 2px;
}

.s { --card-width: 86px; }
.m { --card-width: 164px; }
.l { --card-width: 208px; }

.card {
	flex: 0 0 min(var(--card-width), 88%);
	min-width: 0;
	border-radius: 6px;
	scroll-snap-align: start;
	&:hover, &:focus-visible { outline: 2px solid var(--MI_THEME-accent); }
}

.arrow {
	position: absolute;
	display: grid;
	place-items: center;
	top: 50%;
	transform: translateY(-50%);
	border-radius: 50%;
	width: 32px;
	height: 32px;
	box-shadow: 0 2px 8px var(--MI_THEME-shadow);
	background: var(--MI_THEME-panel);
	color: var(--MI_THEME-fg);
	&:hover, &:focus-visible { color: var(--MI_THEME-accent); }
}

.prev { left: 2px; }
.next { right: 2px; }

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
