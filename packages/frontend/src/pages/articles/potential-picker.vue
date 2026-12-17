<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModalWindow
	ref="dialog"
	:width="800"
	:height="710"
	:withOkButton="!binding"
	:okButtonDisabled="!cards.length"
	@click="close"
	@close="close"
	@esc="close"
	@ok="done"
	@closed="emit('closed')"
>
	<template #header>{{ binding ? t.bind : active ? t.edit : t.library }}</template>
	<div v-if="active && !binding" :class="$style.editor">
		<div :class="$style.actions">
			<button ref="backButton" type="button" class="_textButton" @click="back"><i class="ti ti-arrow-left"></i> {{ t.back }}</button>
			<button v-if="!customCard" type="button" class="_textButton" :disabled="!fields.some(field => active?.[field] != null)" @click="restoreAll">{{ t.restoreAll }}</button>
		</div>
		<div :class="$style.preview">
			<div :class="$style.sample"><PotentialTile :card="active" :entry="entry"/></div>
			<div class="_gaps_s">
				<div :class="$style.field">
					<div :class="$style.actions">
						<strong>{{ t.levelText }}</strong>
						<button
							v-if="!customCard && active.levelText != null" type="button" class="_textButton"
							:aria-label="i18n.ts.reset + ' · ' + t.levelText" @click="restore('levelText')"
						><i class="ti ti-restore"></i> {{ i18n.ts.reset }}</button>
					</div>
					<input v-model="levelText" type="text" :class="$style.control" :aria-label="t.levelText" :placeholder="t.hideLevel">
				</div>
				<button v-if="customCard" type="button" class="_textButton" @click="startBinding"><i class="ti ti-link"></i> {{ t.bind }}</button>
				<template v-else>
					<button
						v-if="entry?.levels.length" type="button" class="_button" :class="[$style.control, $style.menu]"
						:disabled="entry.levels.length === 1" aria-haspopup="menu" @click="chooseLevel($event, entry.levels, active, true)"
					>
						<span>{{ t.effectLevel }} · {{ levelLabel({ level: active.level }) }}</span><i v-if="entry.levels.length > 1" class="ti ti-chevron-down"></i>
					</button>
					<MkLoading v-else-if="!failed && !catalog"/>
					<span v-else role="status">{{ t.unavailable }} <button v-if="failed" type="button" class="_textButton" @click="retry">{{ i18n.ts.retry }}</button></span>
					<span :class="$style.hint">{{ t.languageHint }}</span>
				</template>
			</div>
		</div>
		<div :class="$style.fields">
			<div v-for="field in textFields" :key="field" :class="$style.field">
				<div :class="$style.actions">
					<strong>{{ t[field] }}</strong>
					<button v-if="!customCard && active[field]" type="button" class="_textButton" :aria-label="t.restore + ' · ' + t[field]" @click="restore(field)">
						<i class="ti ti-restore"></i> {{ t.restore }}
					</button>
				</div>
				<textarea
					v-model="active[field]"
					:class="$style.control" :rows="field === 'full' ? 5 : field === 'brief' ? 3 : 1"
					:aria-label="t[field]" :placeholder="original?.[field]"
				></textarea>
				<details v-if="original?.[field]" :class="$style.original">
					<summary><i class="ti ti-chevron-right"></i> {{ t.original }}</summary>
					<div class="_selectable">{{ original[field] }}</div>
				</details>
			</div>
		</div>
	</div>
	<div v-else :class="$style.library">
		<div v-if="binding" :class="$style.binding">
			<button type="button" class="_textButton" @click="returnToEditor"><i class="ti ti-arrow-left"></i> {{ i18n.ts.goBack }}</button>
			<span>{{ t.bindHint }}</span>
		</div>
		<div :class="$style.filters">
			<input ref="search" v-model="query" type="search" :class="$style.control" :aria-label="t.search" :placeholder="t.search">
			<button type="button" class="_button" :class="[$style.control, $style.menu]" aria-haspopup="menu" @click="chooseCategory">
				<span class="_ellipsis">{{ categoryLabel }}</span><i class="ti ti-chevron-down"></i>
			</button>
		</div>
		<div ref="results" :class="$style.results">
			<div v-if="!binding && ((!query && !category) || !matches.length)" :class="$style.templates">
				<button
					v-for="item in templates" :key="item.label" type="button" class="_button" :class="$style.template"
					@click="addBlank(item.card)"
				>
					<span aria-hidden="true" :class="$style.swatch" :style="{ backgroundImage: potentialFrame(item.card) }"><i class="ti ti-plus"></i></span>
					{{ item.label }}
				</button>
			</div>
			<div v-if="failed" role="alert" :class="$style.empty">
				{{ t.unavailable }}
				<button type="button" class="_textButton" @click="retry">{{ i18n.ts.retry }}</button>
			</div>
			<MkLoading v-else-if="!catalog"/>
			<div v-else-if="!matches.length" :class="$style.empty" role="status">{{ t.noResults }}</div>
			<div v-else :class="$style.grid">
				<div v-for="choice in choices" :key="choice.entry.id" :class="$style.choice">
					<button
						type="button" class="_button" :class="[$style.tile, { [$style.picked]: choice.selected }]"
						:aria-label="addLabel(choice)" :disabled="choice.selected" @click="add(choice.card)"
					>
						<PotentialTile :entry="choice.entry" :card="choice.card"/>
					</button>
					<div :class="$style.tools">
						<button
							type="button" class="_button" :class="[$style.control, $style.menu]" aria-haspopup="menu"
							:aria-label="t.chooseLevel + ' · ' + choice.entry.name + ' · ' + levelLabel(choice.card)"
							:disabled="choice.entry.levels.length === 1" @click="chooseLevel($event, choice.entry.levels, choice.card, false)"
						>
							{{ levelLabel(choice.card) }} <i v-if="choice.entry.levels.length > 1" class="ti ti-chevron-down"></i>
						</button>
						<button
							v-tooltip="choice.selected ? t.added : binding ? t.bind : i18n.ts.add"
							type="button" class="_button" :class="$style.add"
							:aria-label="addLabel(choice)" :disabled="choice.selected" @click="add(choice.card)"
						>
							<i :class="choice.selected ? 'ti ti-check' : binding ? 'ti ti-link' : 'ti ti-plus'"></i>
						</button>
					</div>
				</div>
			</div>
			<MkButton v-if="matches.length > shown" :class="$style.more" rounded @click="shown += pageSize">{{ i18n.ts.loadMore }}</MkButton>
		</div>
	</div>
	<template v-if="!active" #footer>
		<div :class="$style.actions">
			<strong role="status">{{ i18n.tsx._potential.selected({ n: cards.length }) }}</strong>
			<div :class="$style.sizes" role="group" :aria-label="t.size">
				<span>{{ t.size }}</span>
				<button
					v-for="(label, key) in sizes" :key="key" type="button" class="_button"
					:aria-pressed="size === key" @click="size = key"
				>{{ label }}</button>
			</div>
		</div>
		<ol v-if="cards.length" ref="selected" :class="[$style.selected, { [$style.animated]: animated }]" @dragover="previewMove" @drop="dropCards">
			<li
				v-for="(card, index) in cards" :key="index"
				draggable="true" :class="{ [$style.placeholder]: placeholder === index }"
				:style="{ transform: shifts[index] }"
				@dragstart="startDrag($event, index)" @dragend="clearDrag"
			>
				<button type="button" class="_button" :class="$style.move" :disabled="index === 0" :aria-label="t.moveEarlier" @click="move(index, index - 1)"><i class="ti ti-chevron-left"></i></button>
				<button
					v-tooltip="t.editText" type="button" class="_button" :class="$style.edit"
					:aria-label="t.editText + ' · ' + [cardLabel(card), levelLabel(card)].filter(Boolean).join(' · ')" @click="edit(index)"
				>
					<span :class="$style.number">{{ index + 1 }}</span>
					<span :class="$style.label">
						<strong class="_ellipsis">{{ cardLabel(card) }}</strong>
						<small class="_ellipsis">{{ levelLabel(card) }} <i class="ti ti-pencil"></i></small>
					</span>
				</button>
				<button type="button" class="_button" :class="$style.move" :disabled="index === cards.length - 1" :aria-label="t.moveLater" @click="move(index, index + 1)"><i class="ti ti-chevron-right"></i></button>
				<button
					type="button" class="_button" :class="$style.remove" :aria-label="i18n.ts.remove + ' · ' + [cardLabel(card), levelLabel(card)].filter(Boolean).join(' · ')"
					@click="cards.splice(index, 1)"
				><i class="ti ti-x"></i></button>
			</li>
		</ol>
	</template>
</MkModalWindow>
</template>

<script lang="ts" setup>
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import MkModalWindow from '@/components/MkModalWindow.vue';
import MkButton from '@/components/MkButton.vue';
import PotentialTile from './potential-tile.vue';
import { levelLabel, potentialFrame, usePotentialCatalog } from './potential-catalog.js';
import { usePotentialSort } from './potential-sort.js';
import { fields, potentialText, textFields } from './potential.js';
import type { PotentialCard, PotentialRef, PotentialRow } from './potential.js';

const props = defineProps<{
	initial?: PotentialRow;
	editIndex?: number;
}>();
const emit = defineEmits<{
	(ev: 'done', row: PotentialRow): void;
	(ev: 'closed'): void;
}>();

const t = i18n.ts._potential;
const sizes = { s: i18n.ts.small, m: i18n.ts.medium, l: i18n.ts.large };
const templates: { label: string; card: PotentialRef }[] = [
	{ label: t.blankCore, card: { id: 'gold', level: 0 } },
	{ label: t.blankGold, card: { id: 'gold', level: 1 } },
	{ label: t.blankRainbow, card: { id: 'rainbow', level: 1 } },
];
const pageSize = 20;
const dialog = useTemplateRef('dialog');
const search = useTemplateRef('search');
const backButton = useTemplateRef('backButton');
const results = useTemplateRef('results');
const selected = useTemplateRef('selected');
const { catalog, lookup, failed, retry } = usePotentialCatalog();
const size = ref<PotentialRow['size']>(props.initial?.size ?? 'm');
const cards = ref<PotentialRef[]>(props.initial?.cards.map(card => ({ ...card })) ?? []);
const editing = ref(props.editIndex);
const active = computed(() => editing.value == null ? undefined : cards.value[editing.value]);
const binding = ref(false);
const customCard = computed(() => active.value && typeof active.value.id !== 'number');
const entry = computed(() => active.value && lookup(active.value.id));
const levelText = computed({
	get: () => active.value ? levelLabel(active.value) : '',
	set(value: string) {
		const card = active.value;
		if (!card) return;
		if (typeof card.id !== 'number') delete card.level;
		card.levelText = value;
	},
});
const original = computed(() => entry.value && active.value?.level != null
	? potentialText({ id: entry.value.id, level: active.value.level }, entry.value)
	: undefined);
const { animated, placeholder, shifts, startDrag, clearDrag, previewMove, dropCards } = usePotentialSort(selected, move);
const query = ref('');
const category = ref('');
const levels = ref<Record<number, number>>({});
const shown = ref(pageSize);
const entries = computed(() => Array.from(catalog.value?.values() ?? []).filter(item => item.levels.length));
const categories = computed(() => Array.from(new Map(entries.value.map(item => [item.category, item.categoryLabel] as const))));
const matches = computed(() => {
	const terms = query.value.toLowerCase().trim().split(/\s+/);
	return entries.value.filter(item => {
		if (category.value && category.value !== item.category) return false;
		if (!terms[0]) return true;
		const text = [item.name, item.character, item.id, item.characterId].join(' ').toLowerCase();
		return terms.every(term => text.includes(term));
	});
});
const choices = computed(() => matches.value.slice(0, shown.value).map(item => {
	const preferred = binding.value ? item.levels.find(l => l.level === active.value?.level) : undefined;
	const card = { id: item.id, level: levels.value[item.id] ?? preferred?.level ?? item.levels[0].level };
	return { entry: item, card, selected: isSelected(card.id, card.level) };
}));
let libraryScroll = 0;

watch([query, category], () => {
	shown.value = pageSize;
	if (results.value) results.value.scrollTop = 0;
});

function cardLabel(card: PotentialRef): string {
	return potentialText(card, lookup(card.id)).name || t.blank;
}

function addLabel(choice: { entry: PotentialCard; card: PotentialRef; selected: boolean }): string {
	return [choice.selected ? t.added : binding.value ? t.bind : i18n.ts.add, choice.entry.character, choice.entry.name, levelLabel(choice.card)].join(' · ');
}

function isSelected(id: number, level: number, except?: number): boolean {
	return cards.value.some((card, index) => index !== except && card.id === id && card.level === level);
}

const categoryLabel = computed(() => categories.value.find(([key]) => key === category.value)?.[1] ?? t.allCategories);

function chooseCategory(event: MouseEvent) {
	os.popupMenu([['', t.allCategories], ...categories.value].map(([key, label]) => ({
		text: label,
		active: category.value === key,
		icon: category.value === key ? 'ti ti-check' : undefined,
		action: () => { category.value = key; },
	})), event.currentTarget);
}

function chooseLevel(event: MouseEvent, available: { level: number }[], card: PotentialRef, editCurrent: boolean) {
	const options = available.filter(({ level }) => !editCurrent || typeof card.id !== 'number' || !isSelected(card.id, level, editing.value));
	os.popupMenu(options.map(({ level }) => ({
		text: levelLabel({ level }),
		active: level === card.level,
		icon: level === card.level ? 'ti ti-check' : undefined,
		action: () => {
			if (editCurrent) card.level = level;
			else if (typeof card.id === 'number') levels.value[card.id] = level;
		},
	})), event.currentTarget);
}

async function move(from: number, to: number) {
	if (from === to || to < 0 || to >= cards.value.length) return;
	cards.value.splice(to, 0, ...cards.value.splice(from, 1));
	await nextTick();
	selected.value?.children[to]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function addBlank(card: PotentialRef) {
	cards.value.push({ ...card });
	await edit(cards.value.length - 1);
}

async function startBinding() {
	binding.value = true;
	query.value = '';
	category.value = '';
	levels.value = {};
	await nextTick();
	search.value?.focus();
}

async function returnToEditor() {
	binding.value = false;
	query.value = '';
	category.value = '';
	levels.value = {};
	libraryScroll = 0;
	await nextTick();
	backButton.value?.focus();
}

async function add(card: PotentialRef) {
	if (typeof card.id !== 'number' || isSelected(card.id, card.level)) return;
	if (binding.value && active.value && editing.value != null) {
		cards.value[editing.value] = { ...active.value, id: card.id, level: card.level };
		await returnToEditor();
		return;
	}
	cards.value.push({ ...card });
	await nextTick();
	selected.value?.lastElementChild?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function edit(index: number) {
	libraryScroll = results.value?.scrollTop ?? 0;
	editing.value = index;
	await nextTick();
	backButton.value?.focus();
}

async function back() {
	editing.value = undefined;
	await nextTick();
	if (results.value) results.value.scrollTop = libraryScroll;
	search.value?.focus({ preventScroll: true });
}

function restore(field: typeof fields[number]) {
	if (active.value) delete active.value[field];
}

function restoreAll() {
	for (const field of fields) restore(field);
}

function done() {
	if (!cards.value.length) return;
	const row = cards.value.map(card => {
		const copy = { ...card };
		for (const field of textFields) {
			if (!copy[field]?.trim()) delete copy[field];
		}
		return copy;
	});
	emit('done', { cards: row, size: size.value });
	close();
}

function close() {
	if (binding.value) return void returnToEditor();
	dialog.value?.close();
}
</script>

<style lang="scss" module>
.library {
	display: flex;
	flex-direction: column;
	height: 100%;
}

.binding {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px 16px;
	padding: var(--MI-margin) var(--MI-margin) 0;
	background: var(--MI_THEME-panel);
	font-size: 0.9em;
}

.templates {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 10px;
	margin-bottom: 18px;
}

.template {
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 10px;
	padding: 10px 4px;
	background: var(--MI_THEME-panel);
	border: 1px solid var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
	font-size: 0.95em;
	font-weight: 700;

	&:hover, &:focus-visible {
		border-color: var(--MI_THEME-accent);
		color: var(--MI_THEME-accent);
	}
}

.swatch {
	flex: none;
	width: 30px;
	aspect-ratio: 500 / 708;
	background: Canvas center / 100% 100% no-repeat;
	border-radius: 3px;
	color: var(--MI_THEME-fgOnAccent);
	font-size: 16px;
	line-height: 20px;
	box-shadow: 0 1px 3px var(--MI_THEME-shadow);
}

.filters {
	display: grid;
	grid-template-columns: minmax(0, 1fr) minmax(88px, 30%);
	gap: 8px;
	padding: var(--MI-margin);
	background: var(--MI_THEME-panel);
	border-bottom: 1px solid var(--MI_THEME-divider);
}

.control {
	box-sizing: border-box;
	width: 100%;
	min-width: 0;
	padding: 8px 10px;
	border-radius: 9px;
	background: var(--MI_THEME-panel);
	border: 1px solid var(--MI_THEME-inputBorder);
	color: var(--MI_THEME-fg);
	font: inherit;
	line-height: 1.5;

	&:focus {
		border-color: var(--MI_THEME-accent);
		outline: 2px solid var(--MI_THEME-focus);
	}
}

.menu {
	display: flex;
	justify-content: space-between;
	align-items: center;
	gap: 6px;
	&:hover:not(:disabled) { border-color: var(--MI_THEME-accent); }
	&:disabled { justify-content: center; opacity: 1; background: var(--MI_THEME-buttonBg); }
	i { font-size: 0.85em; }
}

.results {
	flex: 1;
	overflow-y: auto;
	overscroll-behavior: contain;
	padding: var(--MI-margin);
}

.empty {
	padding: 32px var(--MI-margin);
	text-align: center;
	line-height: 2;
}

.grid {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(min(128px, 100%), 1fr));
	gap: 18px 12px;
}

.choice {
	min-width: 0;
	width: 100%;
	max-width: 160px;
	justify-self: center;
}

.tile {
	display: block;
	width: 100%;
	border-radius: 6px;

	&:hover:not(:disabled),
	&.picked {
		outline: 2px solid var(--MI_THEME-accent);
		outline-offset: 2px;
	}
}

.tools {
	margin-top: 8px;
	display: flex;
	gap: 6px;

	.control {
		flex: 1;
		padding: 4px 8px;
		font-size: 0.9em;
	}
}

.add, .remove, .sizes button {
	display: grid;
	place-items: center;
	width: 34px;
	min-height: 34px;
	border-radius: 8px;
}

.add, .sizes [aria-pressed=true] {
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
}

.add:disabled {
	background: var(--MI_THEME-buttonBg);
	color: var(--MI_THEME-fg);
}

.more {
	display: block;
	margin: 20px auto 0;
}

.actions {
	display: flex;
	align-items: center;
	justify-content: space-between;
	flex-wrap: wrap;
	gap: 6px;
}

.sizes {
	display: flex;
	align-items: center;
	gap: 2px;
	font-size: 0.94em;

	span { margin-right: 4px; }
	button:hover:not([aria-pressed=true]) { background: var(--MI_THEME-buttonHoverBg); }
}

.hint {
	display: block;
	margin-top: 6px;
}

.move {
	width: 28px;
	height: 38px;
	&:disabled { opacity: 0.25; }
	&:hover:not(:disabled) { color: var(--MI_THEME-accent); }
}

.selected {
	position: relative;
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr));
	max-height: min(22dvh, 158px);
	overflow-y: auto;
	list-style: none;
	gap: 8px;
	overscroll-behavior: contain;
	padding: 4px 2px;
	margin: 4px 0 0;

	li {
		cursor: grab;
		min-width: 0;
		display: flex;
		align-items: center;
		border-radius: var(--MI-radius);
		background: var(--MI_THEME-panel);
		border: 1px solid var(--MI_THEME-divider);
	}
}

.selected li.placeholder {
	background: var(--MI_THEME-accentedBg);
	border: 1px dashed var(--MI_THEME-accent);
	> * { opacity: 0.35; }
}

@media (prefers-reduced-motion: no-preference) {
	.animated li:not(.placeholder) { transition: transform 180ms cubic-bezier(0.2, 0, 0, 1); }
}

.edit {
	flex: 1;
	min-width: 0;
	cursor: grab;
	display: flex;
	align-items: center;
	gap: 8px;
	text-align: start;
	padding: 7px 4px 7px 8px;

	&:hover { color: var(--MI_THEME-accent); }
}

.remove:hover {
	color: var(--MI_THEME-error);
}

.number {
	display: grid;
	place-items: center;
	width: 24px;
	height: 24px;
	border-radius: 50%;
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-accent);
}

.label {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	min-width: 48px;
	max-width: 100px;
	gap: 2px;

	small { color: var(--MI_THEME-accent); }
}

.hint, .original {
	font-size: 0.9em;
	line-height: 1.6;
}

.editor {
	display: grid;
	grid-template-columns: 180px minmax(0, 1fr);
	gap: 20px;
	padding: var(--MI-margin);

	> .actions { grid-column: 1 / -1; }
}

.preview {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	align-self: start;
	gap: 14px;
}

.sample {
	width: 100%;
	max-width: 180px;
}

.fields {
	display: grid;
	gap: 16px;
}

.field {
	display: grid;
	gap: 6px;
	min-width: 0;

	textarea {
		resize: vertical;
		min-height: 40px;
	}

	.actions button {
		font-size: 0.9em;
	}
}

.original {
	summary {
		cursor: pointer;
		color: var(--MI_THEME-link);
	}

	div {
		margin-top: 5px;
		padding: 10px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		border-radius: 8px;
		background: var(--MI_THEME-panel);
	}
}

@container (max-width: 560px) {
	.templates { gap: 6px; }
	.template {
		flex-direction: column;
		font-size: 0.85em;
		gap: 6px;
	}

	.editor {
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
	}

	.preview {
		grid-template-columns: 100px minmax(0, 1fr);
		align-items: center;
	}

	.control { font-size: 16px; }
	.grid { gap: 14px 10px; }
}

.original > summary {
	display: flex;
	align-items: center;
	gap: 6px;
	list-style: none;
	&::-webkit-details-marker { display: none; }
	i { color: var(--MI_THEME-accent); font-size: 0.9em; }
}

.original[open] > summary i { transform: rotate(90deg); }
</style>
