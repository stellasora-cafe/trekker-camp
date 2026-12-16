<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<div :class="$style.toolbar" role="toolbar" :aria-label="t.toolbar" @mousedown.prevent>
		<div v-if="!source" :class="[$style.group, $style.formatting]">
			<button type="button" class="_button" :class="[$style.item, $style.format]" :aria-label="t.toolbar" @click="pickFormat">
				<span class="_ellipsis">{{ t[currentKind] }}</span><i class="ti ti-chevron-down"></i>
			</button>
			<button
				v-for="item in commands" :key="item.label" v-tooltip="item.label"
				type="button" class="_button" :class="[$style.item, { [$style.active]: item.on, [$style.structure]: item.structure }]"
				:aria-label="item.label" :aria-pressed="item.on" :disabled="item.disabled"
				@click="run(item.command)"
			>
				<i :class="item.icon"></i>
			</button>
		</div>
		<div :class="$style.group">
			<button v-for="item in inserts" :key="item.label" v-tooltip="item.label" type="button" class="_button" :class="$style.item" :aria-label="item.label" @click="item.action($event)">
				<i :class="item.icon"></i>
			</button>
		</div>
		<button v-tooltip="source ? t.rich : t.source" type="button" class="_button" :class="[$style.item, $style.switcher, { [$style.active]: source }]" :aria-pressed="source" :aria-label="source ? t.rich : t.source" @click="toggleSource">
			<i :class="source ? 'ti ti-writing' : 'ti ti-code'"></i> <span>{{ source ? t.rich : t.source }}</span>
		</button>
	</div>
	<slot></slot>
	<textarea
		v-show="source" ref="raw" v-model="body" :class="$style.raw" :placeholder="t.body"
		:aria-label="t.source" :readonly="disabled" @keydown.ctrl.s.prevent="emit('save')" @keydown.meta.s.prevent="emit('save')"
		@paste="pasteFiles" @drop="dropFiles"
	></textarea>
	<div v-show="!source" ref="surface" :class="$style.surface" @click.self="focus"></div>
</div>
</template>

<script lang="ts" setup>
import { computed, createVNode, defineAsyncComponent, getCurrentInstance, nextTick, onBeforeUnmount, onMounted, ref, render, shallowRef, useTemplateRef, watch } from 'vue';
import { parse } from 'mfm-js';
import { EditorView } from 'prosemirror-view';
import { toggleMark } from 'prosemirror-commands';
import { closeHistory, undo, redo } from 'prosemirror-history';
import { Slice } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { Command, EditorState } from 'prosemirror-state';
import type { entities } from 'misskey-js';
import { url } from '@@/js/config.js';
import { serializeMfmTable } from '@@/js/mfm-table.js';
import { i18n } from '@/i18n.js';
import { ensureSignin } from '@/i.js';
import { mfmFunctionPicker } from '@/utility/mfm-function-picker.js';
import { Autocomplete } from '@/utility/autocomplete.js';
import { articleLink, articlePostId, articleBlocks } from '@/utility/article-mfm.js';
import type { ArticleKind } from '@/utility/article-mfm.js';
import MkMfm from '@/components/global/MkMfm.js';
import * as os from '@/os.js';
import { articleSchema, articleState, articleSource, inlineSource, changeKind, indentBlock, articleDoc } from './article-editor.js';
import { parsePotentials, potentialSource } from './potential.js';
import type { PotentialRow } from './potential.js';
import PotentialStrip from './potential-strip.vue';
import 'prosemirror-view/style/prosemirror.css';

const props = defineProps<{ files: entities.DriveFile[]; disabled: boolean }>();
const body = defineModel<string>({ required: true });
const emit = defineEmits<{
	(ev: 'save'): void;
	(ev: 'media', e: MouseEvent): void;
	(ev: 'upload', files: File[]): void;
}>();

const t = i18n.ts._article;
const user = ensureSignin();
const appContext = getCurrentInstance()!.appContext;
const surface = useTemplateRef('surface');
const raw = useTemplateRef('raw');
const source = ref(false);
const state = shallowRef<EditorState>();
let view: EditorView | null = null;
let autocomplete: Autocomplete | null = null;
let lastSource = '';

const currentKind = computed<ArticleKind>(() => state.value?.selection.$from.parent.attrs.kind ?? 'paragraph');

function active(name: string) {
	if (!state.value) return false;
	const { from, to, empty, $from } = state.value.selection;
	const mark = articleSchema.marks[name];
	return empty ? !!mark.isInSet(state.value.storedMarks ?? $from.marks()) : state.value.doc.rangeHasMark(from, to, mark);
}

const commands = computed<{ label: string; icon: string; command: Command; on?: boolean; disabled?: boolean; structure?: boolean }[]>(() => [
	{ label: t.bold, icon: 'ti ti-bold', command: toggleMark(articleSchema.marks.bold), on: active('bold') },
	{ label: t.italic, icon: 'ti ti-italic', command: toggleMark(articleSchema.marks.italic), on: active('italic') },
	{ label: t.strike, icon: 'ti ti-strikethrough', command: toggleMark(articleSchema.marks.strike), on: active('strike') },
	{ label: t.bullet, structure: true, icon: 'ti ti-list', command: changeKind('bullet'), on: currentKind.value === 'bullet' },
	{ label: t.ordered, structure: true, icon: 'ti ti-list-numbers', command: changeKind('ordered'), on: currentKind.value === 'ordered' },
	{ label: t.quote, structure: true, icon: 'ti ti-blockquote', command: changeKind('quote'), on: currentKind.value === 'quote' },
	{ label: t.outdent, structure: true, icon: 'ti ti-indent-decrease', command: indentBlock(-1) },
	{ label: t.indent, structure: true, icon: 'ti ti-indent-increase', command: indentBlock(1) },
	{ label: t.undo, icon: 'ti ti-arrow-back-up', command: undo, disabled: !state.value || !undo(state.value) },
	{ label: t.redo, icon: 'ti ti-arrow-forward-up', command: redo, disabled: !state.value || !redo(state.value) },
]);

const inserts = computed(() => [
	{ label: t.insertMedia, icon: 'ti ti-photo-plus', action: (event: MouseEvent) => emit('media', event) },
	{ label: i18n.ts._potential.insert, icon: 'ti ti-cards', action: () => pickPotentials() },
	{ label: t.insertNote, icon: 'ti ti-message-plus', action: embedNote },
	{ label: !source.value && active('link') ? t.unlink : t.link, icon: 'ti ti-link', action: link },
	{ label: i18n.ts._longNote.insertTable, icon: 'ti ti-table', action: insertTable },
	{ label: i18n.ts.emoji, icon: 'ti ti-mood-smile', action: emoji },
	{ label: i18n.ts.mention, icon: 'ti ti-at', action: mention },
	{ label: t.mfm, icon: 'ti ti-palette', action: decoration },
]);

function run(command: Command) {
	if (!view || props.disabled) return;
	command(view.state, view.dispatch, view);
	view.focus();
}

function pickFormat(event: MouseEvent) {
	const kinds: ArticleKind[] = ['paragraph', 'heading', 'subheading', 'quote', 'code'];
	const collapsed = commands.value.filter(item => item.structure && item.label !== t.quote);
	os.popupMenu([
		...kinds.map(kind => ({
			text: t[kind],
			active: currentKind.value === kind,
			action: () => run(changeKind(kind)),
		})),
		{ type: 'divider' },
		...collapsed.map(item => ({ text: item.label, icon: item.icon, active: item.on, action: () => run(item.command) })),
	], event.currentTarget);
}

function selectedText() {
	if (source.value && raw.value) return body.value.slice(raw.value.selectionStart, raw.value.selectionEnd);
	if (!view) return '';
	const { from, to } = view.state.selection;
	if (from === to) return '';
	return view.state.doc.textBetween(from, to, '\n');
}

function focus() {
	if (source.value) raw.value?.focus();
	else view?.focus();
}

function insert(value: string, separate = false) {
	if (props.disabled) return;
	if (source.value && raw.value) {
		const start = raw.value.selectionStart;
		const end = raw.value.selectionEnd;
		const text = separate ? '\n' + value + '\n' : value;
		body.value = body.value.slice(0, start) + text + body.value.slice(end);
		nextTick(() => {
			focus();
			raw.value?.setSelectionRange(start + text.length, start + text.length);
		});
	} else if (view) {
		const doc = articleDoc(separate ? '\n' + value + '\n' : value);
		view.dispatch(view.state.tr.replaceSelection(new Slice(doc.content, 1, 1)).scrollIntoView());
		view.focus();
	}
}

async function link() {
	if (!source.value && view && active('link')) {
		const { $from, from, to, empty } = view.state.selection;
		let left = from;
		let right = to;
		if (empty) {
			const type = articleSchema.marks.link;
			while (left > $from.start() && view.state.doc.rangeHasMark(left - 1, left, type)) left--;
			while (right < $from.end() && view.state.doc.rangeHasMark(right, right + 1, type)) right++;
		}
		view.dispatch(view.state.tr.removeMark(left, right, articleSchema.marks.link));
		view.focus();
		return;
	}
	const selection = selectedText();
	const input = await os.inputText({ title: t.link, type: 'url', placeholder: 'https://', minLength: 1 });
	if (input.canceled) return;
	const href = articleLink(input.result);
	if (!href) return os.alert({ type: 'error', text: t.invalidLink });
	if (!source.value && view && selection) {
		run(toggleMark(articleSchema.marks.link, { href }));
	} else {
		const label = selection ? { canceled: false, result: selection } : await os.inputText({ title: t.linkText, default: href });
		if (!label.canceled) insert('[' + (label.result || href) + '](' + href + ')');
	}
}

async function embedNote() {
	const input = await os.inputText({ title: t.insertNote, placeholder: t.noteUrl, minLength: 1 });
	if (input.canceled) return;
	const href = articleLink(input.result);
	const id = href && articlePostId(articleBlocks(href)[0], url);
	if (!id) return os.alert({ type: 'error', text: t.invalidNote });
	insert(url + '/notes/' + id, true);
}

function updatePotentials(row: PotentialRow, getPos: () => number | undefined) {
	if (!view || props.disabled || source.value) return null;
	const pos = getPos();
	if (pos == null || view.state.doc.nodeAt(pos)?.type !== articleSchema.nodes.mfm) return null;
	view.dispatch(closeHistory(view.state.tr.setNodeMarkup(pos, undefined, { source: potentialSource(row) })));
	view.focus();
	const dom = view.nodeDOM(pos);
	return dom instanceof HTMLElement ? dom : null;
}

function pickPotentials(initial?: PotentialRow, editIndex?: number, getPos?: () => number | undefined) {
	if (props.disabled) return;
	let target: Element | null = null;
	const { dispose } = os.popup(defineAsyncComponent(() => import('./potential-picker.vue')), { initial, editIndex }, {
		done: (row: PotentialRow) => {
			if (getPos) {
				target = updatePotentials(row, getPos);
				return;
			}
			if (!view || props.disabled) return;
			const editor = view;
			const value = potentialSource(row);
			const start = editor.state.selection.from;
			insert(value, true);
			if (source.value) return;
			editor.state.doc.nodesBetween(start, editor.state.selection.to, (node, pos) => {
				if (node.type !== articleSchema.nodes.mfm || node.attrs.source !== value) return;
				const dom = editor.nodeDOM(pos);
				if (dom instanceof HTMLElement) target = dom;
			});
		},
		closed: () => {
			dispose();
			// The picker holds focus until its closing transition finishes.
			if (!target?.isConnected) return;
			const card = editIndex == null ? null : target.querySelector('[data-potential-index="' + editIndex + '"]');
			(card ?? target).scrollIntoView({ block: 'nearest', inline: 'nearest' });
		},
	});
}

function insertTable() {
	const { dispose } = os.popup(defineAsyncComponent(() => import('@/components/MkTableEditorDialog.vue')), {
		initialRows: null,
	}, {
		done: (rows: string[][]) => insert(serializeMfmTable(rows), true),
		closed: () => dispose(),
	});
}

async function emoji(event: MouseEvent) {
	const code = await os.pickEmoji(event.currentTarget as HTMLElement, {});
	if (code) insert(code);
}

async function mention() {
	const selected = await os.selectUser({ localOnly: true });
	if (selected) insert('@' + selected.username + ' ');
}

function decoration(event: MouseEvent) {
	let text = selectedText();
	if (!source.value && view && view.state.selection.$from.sameParent(view.state.selection.$to)) {
		text = inlineSource(view.state.doc.slice(view.state.selection.from, view.state.selection.to).content);
	}
	mfmFunctionPicker(event.currentTarget, async tag => {
		if (!text) {
			const input = await os.inputText({ title: t.effectText, minLength: 1 });
			if (input.canceled) return;
			text = input.result;
		}
		insert('$[' + tag + ' ' + text + ']');
	});
}

function pasteFiles(event: ClipboardEvent) {
	const files = Array.from(event.clipboardData?.files ?? []);
	if (!files.length) return false;
	event.preventDefault();
	emit('upload', files);
	return true;
}

function dropFiles(event: DragEvent) {
	const files = Array.from(event.dataTransfer?.files ?? []);
	if (!files.length) return false;
	event.preventDefault();
	if (view && !source.value) {
		const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
		if (pos) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos.pos))));
	}
	emit('upload', files);
	return true;
}

function reset(text: string) {
	lastSource = text;
	state.value = articleState(text, link, () => emit('save'));
	view?.updateState(state.value);
}

function toggleSource() {
	source.value = !source.value;
	if (!source.value && body.value !== lastSource) reset(body.value);
	nextTick(focus);
}

onMounted(() => {
	reset(body.value);
	autocomplete = new Autocomplete(raw.value!, body);
	view = new EditorView(surface.value!, {
		state: state.value!,
		editable: () => !props.disabled,
		attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': t.body, 'data-placeholder': t.body },
		dispatchTransaction(tr) {
			if (!view) return;
			const next = view.state.apply(tr);
			view.updateState(next);
			state.value = next;
			if (tr.docChanged) {
				lastSource = articleSource(next.doc);
				body.value = lastSource;
			}
		},
		handlePaste: (_view, event) => pasteFiles(event),
		handleDrop: (_view, event) => dropFiles(event),
		handleClick: (_view, _pos, event) => {
			if ((event.target as Element).closest('a')) event.preventDefault();
			return false;
		},
		nodeViews: {
			mfm(node, _editor, getPos) {
				const dom = window.document.createElement('span');
				dom.setAttribute('contenteditable', 'false');
				const row = node.attrs.source.startsWith('$[potentials') ? parsePotentials(parse(node.attrs.source)[0]) : null;
				if (row) {
					dom.className = 'article-potentials';
					const cards = createVNode(PotentialStrip, {
						row,
						editable: true,
						onEdit: (index?: number) => pickPotentials(row, index, getPos),
						onReorder: (next: PotentialRow) => updatePotentials(next, getPos),
					});
					cards.appContext = appContext;
					render(cards, dom);
					return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy: () => render(null, dom) };
				}
				dom.className = 'article-mfm';
				const vnode = createVNode(MkMfm, { text: node.attrs.source, files: props.files, author: user });
				vnode.appContext = appContext;
				render(vnode, dom);
				return { dom, destroy: () => render(null, dom) };
			},
		},
	});
});

watch(body, value => {
	if (view && !source.value && value !== lastSource) reset(value);
});
watch(() => props.disabled, () => view?.setProps({ editable: () => !props.disabled }));

onBeforeUnmount(() => {
	autocomplete?.detach();
	view?.destroy();
	view = null;
});

defineExpose({ insert, focus });
</script>

<style lang="scss" module>
.root {
	min-width: 0;
}

.toolbar {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 4px 6px;
	padding: 6px 10px;
	position: sticky;
	z-index: 2;
	top: calc(var(--MI-stickyTop, 0px) + 53px);
	border-bottom: 1px solid var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);
	box-sizing: border-box;
}

.group {
	display: flex;
	flex: none;
	gap: 2px;
	border-inline-end: 1px solid var(--MI_THEME-divider);
	padding-inline-end: 6px;
}

.item {
	flex: none;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	border-radius: 8px;
	width: 34px;
	height: 34px;
	font-size: 18px;

	&:hover, &:focus-visible, &.active {
		background: var(--MI_THEME-accentedBg);
		color: var(--MI_THEME-accent);
	}

	&:disabled { opacity: 0.35; }
}

.format, .switcher {
	font-size: 0.85em;
	font-weight: bold;
	width: auto;
	gap: 5px;
	padding-inline: 8px;
	white-space: nowrap;
}

.format { max-width: 110px; }
.switcher { margin-inline-start: auto; }

@container (max-width: 880px) {
	.formatting {
		width: 100%;
		border: 0;
		padding: 0;
	}
	.formatting > :nth-last-child(2) { margin-inline-start: auto; }
	.group { border: 0; padding-inline-end: 0; }
}

@container (max-width: 510px) {
	.toolbar { padding-inline: 6px; }
	.structure { display: none; }
	.format { max-width: 94px; }
}

@container (max-width: 390px) {
	.switcher span { display: none; }
	.group { gap: 0; }
	.item:not(.format) { width: min(36px, 10.6cqw); padding-inline: 0; }
	.format { max-width: 27cqw; }
}

.surface, .raw {
	padding: 8px var(--article-gutter) 24vh;
	min-height: 45vh;
	display: block;
	box-sizing: border-box;
	line-height: 1.85;
	font-size: 17px;
	color: var(--MI_THEME-fg);
	overflow-wrap: anywhere;
	cursor: text;
}

.raw {
	width: 100%;
	background: none;
	border: none;
	outline: none;
	resize: vertical;
	field-sizing: content;
	font-family: monospace;
	font-size: 15px;
	min-height: 65dvh;
}

.surface :global(.ProseMirror) {
	counter-reset: article-number;
	min-height: 40dvh;
	outline: none;
	caret-color: var(--MI_THEME-accent);
	scroll-margin-top: calc(var(--MI-stickyTop, 0px) + 146px);

	&:has(> div:only-child > br:only-child)::before {
		content: attr(data-placeholder);
		opacity: 0.5;
		float: left;
		height: 0;
		pointer-events: none;
	}

	> [data-kind] {
		position: relative;
		margin-block: 0.65em;
	}

	> h2, > h3 {
		line-height: 1.32;
		font-weight: 800;
		letter-spacing: -0.02em;
	}

	> h2 { font-size: 1.55em; }
	> h3 { font-size: 1.22em; }

	> blockquote {
		border-inline-start: 3px solid var(--MI_THEME-accent);
		padding-inline-start: 1em;
		margin-right: 0;
		opacity: 0.85;
	}

	> pre {
		background: var(--MI_THEME-bg);
		border-radius: var(--MI-radius);
		padding: 12px;
		font-family: monospace;
		white-space: pre-wrap;
	}

	a { color: var(--MI_THEME-link); text-decoration: underline; }
	em { font-style: italic; }
	strong { font-weight: 800; }
	> :not([data-kind='ordered']) { counter-reset: article-number; }
	> [data-kind='bullet'], > [data-kind='ordered'] {
		padding-inline-start: 1.8em;
		margin-block: 0.2em;

		&::before {
			position: absolute;
			inset-inline-start: 0;
			color: var(--MI_THEME-accent);
			content: '•';
			font-weight: bold;
		}
	}
	> [data-kind='ordered'] {
		counter-increment: article-number;
		&::before { content: counter(article-number) '.'; }
	}

	:global(.article-potentials) {
		display: inline-block;
		box-sizing: border-box;
		width: 100%;
		vertical-align: middle;
		scroll-margin-block: calc(var(--MI-stickyTop, 0px) + 160px) 40px;
		cursor: default;
	}

	:global(.article-mfm) {
		border-radius: 4px;
		> * { pointer-events: none; }
	}

	:global(.ProseMirror-selectednode) { outline: 2px solid var(--MI_THEME-accent); }
}
</style>
