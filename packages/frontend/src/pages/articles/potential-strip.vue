<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.group">
	<div :class="[$style.strip, $style[row.size]]" :style="{ '--columns': rowLimit }">
		<button
			v-for="(card, index) in row.cards" :key="index" type="button" class="_button" :class="$style.card" :data-potential-index="index"
			:title="editable ? t.doubleClick : t.detail"
			@click="select(index, $event)" @dblclick.prevent="editable && emit('edit', index)"
		>
			<PotentialTile :card="card" :entry="catalog?.get(card.id)"/>
		</button>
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
import { computed, defineAsyncComponent, ref, useTemplateRef } from 'vue';
import { i18n } from '@/i18n.js';
import { usePotentialCatalog } from './potential-catalog.js';
import { potentialText, rowLimit } from './potential.js';
import type { PotentialRow } from './potential.js';
import PotentialTile from './potential-tile.vue';

const MkModalWindow = defineAsyncComponent(() => import('@/components/MkModalWindow.vue'));
const props = defineProps<{ row: PotentialRow; editable?: boolean }>();
const emit = defineEmits<{ (ev: 'edit', index?: number): void }>();
const t = i18n.ts._potential;
const { catalog, failed, retry } = usePotentialCatalog();
const dialog = useTemplateRef('dialog');
const detail = ref<number | null>(null);
const current = computed(() => detail.value == null ? null : props.row.cards[detail.value]);
const entry = computed(() => current.value ? catalog.value?.get(current.value.id) : undefined);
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
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	max-width: calc((var(--card-width) + 8px) * var(--columns) - 8px);
	padding: 4px 0 8px;
}

.s { --card-width: 86px; }
.m { --card-width: 164px; }
.l { --card-width: 208px; }

.card {
	flex: 0 0 min(var(--card-width), 100%);
	min-width: 0;
	border-radius: 6px;
	&:hover, &:focus-visible { outline: 2px solid var(--MI_THEME-accent); }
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
