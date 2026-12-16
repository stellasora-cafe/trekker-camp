<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModalWindow
	ref="dialog"
	:width="800"
	:height="710"
	:withOkButton="true"
	:okButtonDisabled="!cards.length"
	@click="close"
	@close="close"
	@esc="close"
	@ok="done"
	@closed="emit('closed')"
>
	<template #header>{{ active ? t.edit : t.library }}</template>
	<div v-if="failed" role="alert" :class="$style.empty">
		{{ t.unavailable }}
		<button v-if="active" type="button" class="_textButton" @click="back">{{ t.back }}</button>
		<button type="button" class="_textButton" @click="retry">{{ i18n.ts.retry }}</button>
	</div>
	<MkLoading v-else-if="!catalog"/>
	<div v-else-if="active" :class="$style.editor">
		<div :class="$style.actions">
			<button ref="backButton" type="button" class="_textButton" @click="back"><i class="ti ti-arrow-left"></i> {{ t.back }}</button>
			<button type="button" class="_textButton" :disabled="!fields.some(field => active?.[field])" @click="restoreAll">{{ t.restoreAll }}</button>
		</div>
		<div :class="$style.preview">
			<div :class="$style.sample"><PotentialTile :card="active" :entry="entry"/></div>
			<div class="_gaps_s">
				<button
					v-if="entry" type="button" class="_button" :class="[$style.control, $style.menu]"
					:aria-label="t.chooseLevel + ' · ' + levelLabel(active.level)" :disabled="entry.levels.length === 1"
					aria-haspopup="menu" @click="chooseLevel($event, entry, active, true)"
				>
					{{ levelLabel(active.level) }} <i v-if="entry.levels.length > 1" class="ti ti-chevron-down"></i>
				</button>
				<span v-else role="status">{{ t.unavailable }}</span>
				<span :class="$style.hint">{{ t.languageHint }}</span>
			</div>
		</div>
		<div :class="$style.fields">
			<div v-for="field in fields" :key="field" :class="$style.field">
				<div :class="$style.actions">
					<strong>{{ t[field] }}</strong>
					<button v-if="active[field]" type="button" class="_textButton" :aria-label="t.restore + ' · ' + t[field]" @click="restore(field)">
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
		<div :class="$style.filters">
			<input ref="search" v-model="query" type="search" :class="$style.control" :aria-label="t.search" :placeholder="t.search">
			<button type="button" class="_button" :class="[$style.control, $style.menu]" aria-haspopup="menu" @click="chooseCategory">
				<span class="_ellipsis">{{ categoryLabel }}</span><i class="ti ti-chevron-down"></i>
			</button>
		</div>
		<div ref="results" :class="$style.results">
			<div v-if="!matches.length" :class="$style.empty" role="status">{{ t.noResults }}</div>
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
							:aria-label="t.chooseLevel + ' · ' + choice.entry.name + ' · ' + levelLabel(choice.card.level)"
							:disabled="choice.entry.levels.length === 1" @click="chooseLevel($event, choice.entry, choice.card, false)"
						>
							{{ levelLabel(choice.card.level) }} <i v-if="choice.entry.levels.length > 1" class="ti ti-chevron-down"></i>
						</button>
						<button
							v-tooltip="choice.selected ? t.added : i18n.ts.add"
							type="button" class="_button" :class="$style.add"
							:aria-label="addLabel(choice)" :disabled="choice.selected" @click="add(choice.card)"
						>
							<i :class="choice.selected ? 'ti ti-check' : 'ti ti-plus'"></i>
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
		<ol v-if="cards.length" ref="selected" :class="[$style.selected, { [$style.animated]: prefer.s.animation && dragging != null }]" @dragover="previewMove" @drop="dropCards">
			<li
				v-for="(card, index) in cards" :key="card.id + ':' + card.level"
				draggable="true" :class="{ [$style.placeholder]: target != null && dragging === index }"
				:style="{ transform: shifts[index] }"
				@dragstart="startDrag($event, index)" @dragend="clearDrag"
			>
				<button type="button" class="_button" :class="$style.move" :disabled="index === 0" :aria-label="t.moveEarlier" @click="move(index, index - 1)"><i class="ti ti-chevron-left"></i></button>
				<button
					v-tooltip="t.editText" type="button" class="_button" :class="$style.edit"
					:aria-label="t.editText + ' · ' + cardLabel(card) + ' · ' + levelLabel(card.level)" @click="edit(index)"
				>
					<span :class="$style.number">{{ index + 1 }}</span>
					<span :class="$style.label">
						<strong class="_ellipsis">{{ cardLabel(card) }}</strong>
						<small>{{ levelLabel(card.level) }} <i class="ti ti-pencil"></i></small>
					</span>
				</button>
				<button type="button" class="_button" :class="$style.move" :disabled="index === cards.length - 1" :aria-label="t.moveLater" @click="move(index, index + 1)"><i class="ti ti-chevron-right"></i></button>
				<button
					type="button" class="_button" :class="$style.remove" :aria-label="i18n.ts.remove + ' · ' + cardLabel(card) + ' · ' + levelLabel(card.level)"
					@click="cards.splice(index, 1)"
				><i class="ti ti-x"></i></button>
			</li>
		</ol>
		<div :class="$style.hint">{{ i18n.tsx._potential.limit({ max: rowLimit }) }}</div>
	</template>
</MkModalWindow>
</template>

<script lang="ts" setup>
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import { prefer } from '@/preferences.js';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import MkModalWindow from '@/components/MkModalWindow.vue';
import MkButton from '@/components/MkButton.vue';
import PotentialTile from './potential-tile.vue';
import { usePotentialCatalog } from './potential-catalog.js';
import { potentialText, rowLimit } from './potential.js';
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
const fields = ['name', 'character', 'brief', 'full'] as const;
const sizes = { s: i18n.ts.small, m: i18n.ts.medium, l: i18n.ts.large };
const pageSize = 20;
const dialog = useTemplateRef('dialog');
const search = useTemplateRef('search');
const backButton = useTemplateRef('backButton');
const results = useTemplateRef('results');
const selected = useTemplateRef('selected');
const { catalog, failed, retry } = usePotentialCatalog();
const size = ref<PotentialRow['size']>(props.initial?.size ?? 'm');
const cards = ref<PotentialRef[]>(props.initial?.cards.map(card => ({ ...card })) ?? []);
const editing = ref(props.editIndex);
const active = computed(() => editing.value == null ? undefined : cards.value[editing.value]);
const entry = computed(() => active.value && catalog.value?.get(active.value.id));
const original = computed(() => entry.value && active.value
	? potentialText({ id: entry.value.id, level: active.value.level }, entry.value)
	: undefined);
const dragging = ref<number | null>(null);
const target = ref<number | null>(null);
const shifts = ref<Record<number, string>>({});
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
	const card = { id: item.id, level: levels.value[item.id] ?? item.levels[0].level };
	return { entry: item, card, selected: isSelected(card.id, card.level) };
}));
let libraryScroll = 0;

watch([query, category], () => {
	shown.value = pageSize;
	if (results.value) results.value.scrollTop = 0;
});

function levelLabel(level: number): string {
	return level ? i18n.tsx._potential.level({ n: level }) : t.core;
}

function cardLabel(card: PotentialRef): string {
	return potentialText(card, catalog.value?.get(card.id)).name;
}

function addLabel(choice: { entry: PotentialCard; card: PotentialRef; selected: boolean }): string {
	return [choice.selected ? t.added : i18n.ts.add, choice.entry.character, choice.entry.name, levelLabel(choice.card.level)].join(' · ');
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

function chooseLevel(event: MouseEvent, item: PotentialCard, card: PotentialRef, editCurrent: boolean) {
	const options = item.levels.filter(({ level }) => !editCurrent || !isSelected(item.id, level, editing.value));
	os.popupMenu(options.map(({ level }) => ({
		text: levelLabel(level),
		active: level === card.level,
		icon: level === card.level ? 'ti ti-check' : undefined,
		action: () => {
			if (editCurrent) card.level = level;
			else levels.value[item.id] = level;
		},
	})), event.currentTarget);
}

function startDrag(event: DragEvent, index: number) {
	dragging.value = index;
	if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function clearDrag() {
	dragging.value = null;
	target.value = null;
	shifts.value = {};
}

function previewMove(event: DragEvent) {
	const list = selected.value;
	const from = dragging.value;
	if (!list || from == null) return;
	event.preventDefault();
	if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';

	// Hit-test the original grid slots, independent of the animated transforms.
	const bounds = list.getBoundingClientRect();
	const x = event.clientX - bounds.left + list.scrollLeft;
	const y = event.clientY - bounds.top + list.scrollTop;
	const slots = Array.from(list.children) as HTMLElement[];
	let nearest = Infinity;
	let to = from;
	for (const [index, slot] of slots.entries()) {
		const distance = Math.hypot(x - slot.offsetLeft - slot.offsetWidth / 2, y - slot.offsetTop - slot.offsetHeight / 2);
		if (distance < nearest) {
			nearest = distance;
			to = index;
		}
	}
	if (to === target.value) return;
	target.value = to;
	const offsets: Record<number, string> = {};
	for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
		const dest = slots[i === from ? to : i + Math.sign(from - to)];
		offsets[i] = 'translate(' + (dest.offsetLeft - slots[i].offsetLeft) + 'px, ' + (dest.offsetTop - slots[i].offsetTop) + 'px)';
	}
	shifts.value = offsets;
}

function dropCards(event: DragEvent) {
	if (dragging.value == null) return;
	event.preventDefault();
	event.stopPropagation();
	const from = dragging.value;
	const to = target.value ?? from;
	clearDrag();
	void move(from, to);
}

async function move(from: number, to: number) {
	if (from === to || to < 0 || to >= cards.value.length) return;
	cards.value.splice(to, 0, ...cards.value.splice(from, 1));
	await nextTick();
	selected.value?.children[to]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function add(card: PotentialRef) {
	if (isSelected(card.id, card.level)) return;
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
		for (const field of fields) {
			if (!copy[field]?.trim()) delete copy[field];
		}
		return copy;
	});
	emit('done', { cards: row, size: size.value });
	close();
}

function close() {
	dialog.value?.close();
}
</script>

<style lang="scss" module>
.library {
	display: flex;
	flex-direction: column;
	height: 100%;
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
