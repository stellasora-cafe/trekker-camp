/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { Schema } from 'prosemirror-model';
import { splitBlockAs, setBlockType, toggleMark, baseKeymap } from 'prosemirror-commands';
import { undo, redo, history } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { EditorState } from 'prosemirror-state';
import type { Fragment, Mark, Node as EditorNode } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';
import { articleBlocks, articleLink } from '@/utility/article-mfm.js';
import type { ArticleKind } from '@/utility/article-mfm.js';

export const articleSchema = new Schema({
	nodes: {
		doc: { content: 'paragraph+' },
		paragraph: {
			content: 'inline*',
			attrs: { kind: { default: 'paragraph' }, indent: { default: 0 }, lang: { default: null } },
			parseDOM: [
				{ tag: 'h1, h2', attrs: { kind: 'heading' } },
				{ tag: 'h3, h4, h5, h6', attrs: { kind: 'subheading' } },
				{ tag: 'blockquote', attrs: { kind: 'quote' } },
				{ tag: 'pre', attrs: { kind: 'code' }, preserveWhitespace: 'full' },
				{ tag: 'ol > li', attrs: { kind: 'ordered' } },
				{ tag: 'li', attrs: { kind: 'bullet' } },
				{ tag: 'p' }, { tag: 'div' },
			],
			toDOM(node) {
				const kind = node.attrs.kind;
				const tag = kind === 'heading' ? 'h2' : kind === 'subheading' ? 'h3' : kind === 'quote' ? 'blockquote' : kind === 'code' ? 'pre' : 'div';
				return [tag, { 'data-kind': kind, 'data-indent': node.attrs.indent, style: 'margin-inline-start: ' + node.attrs.indent * 1.5 + 'em' }, 0];
			},
		},
		text: { group: 'inline' },
		break: { group: 'inline', inline: true, selectable: false, parseDOM: [{ tag: 'br' }], toDOM: () => ['br'] },
		mfm: {
			group: 'inline', inline: true, atom: true, draggable: true,
			attrs: { source: {} },
			toDOM: node => ['span', node.attrs.source],
			leafText: node => node.attrs.source,
		},
	},
	marks: {
		link: {
			attrs: { href: {}, silent: { default: false } },
			inclusive: false,
			parseDOM: [{
				tag: 'a[href]',
				getAttrs: el => {
					const href = articleLink(el.getAttribute('href') ?? '');
					return href ? { href } : false;
				},
			}],
			toDOM: mark => ['a', { href: mark.attrs.href, rel: 'noopener noreferrer' }, 0],
		},
		bold: { parseDOM: [{ tag: 'b' }, { tag: 'strong' }, { style: 'font-weight=bold' }], toDOM: () => ['strong', 0] },
		italic: { parseDOM: [{ tag: 'i' }, { tag: 'em' }, { style: 'font-style=italic' }], toDOM: () => ['em', 0] },
		strike: { parseDOM: [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }], toDOM: () => ['s', 0] },
		code: { excludes: '_', code: true, parseDOM: [{ tag: 'code' }], toDOM: () => ['code', 0] },
	},
});

function readInline(nodes: mfm.MfmNode[], marks: Mark[] = [], result: EditorNode[] = []): EditorNode[] {
	for (const node of nodes) {
		if (node.type === 'bold' || node.type === 'italic' || node.type === 'strike') {
			readInline(node.children, [...marks, articleSchema.mark(node.type)], result);
		} else if (node.type === 'link' && articleLink(node.props.url)) {
			readInline(node.children, [...marks, articleSchema.mark('link', { href: node.props.url, silent: node.props.silent })], result);
		} else if (node.type === 'inlineCode' && node.props.code) {
			result.push(articleSchema.text(node.props.code, [...marks, articleSchema.mark('code')]));
		} else if (node.type === 'text' || node.type === 'unicodeEmoji' || node.type === 'hashtag' || node.type === 'mention' || node.type === 'url') {
			const value = node.type === 'text' ? node.props.text : mfm.toString(node);
			if (value) result.push(articleSchema.text(value, marks));
		} else {
			result.push(articleSchema.nodes.mfm.create({ source: mfm.toString(node) }, null, marks));
		}
	}
	return result;
}

export function articleDoc(text: string): EditorNode {
	return articleSchema.node('doc', null, articleBlocks(text).map(block => {
		const code = block.nodes[0];
		if (block.kind === 'code' && code?.type === 'blockCode') {
			return articleSchema.node('paragraph', { kind: 'code', lang: code.props.lang },
				code.props.code ? articleSchema.text(code.props.code) : undefined);
		}
		return articleSchema.node('paragraph', { kind: block.kind, indent: block.indent }, readInline(block.nodes));
	}));
}

function marker(mark: Mark, close: boolean): string {
	switch (mark.type.name) {
		case 'link': return close ? '](' + mark.attrs.href + ')' : mark.attrs.silent ? '?[' : '[';
		case 'italic': return close ? '</i>' : '<i>';
		case 'strike': return close ? '</s>' : '<s>';
		case 'code': return '\x60';
		default: return close ? '</b>' : '<b>';
	}
}

export function inlineSource(content: Fragment): string {
	let value = '';
	let active: readonly Mark[] = [];

	function sync(marks: readonly Mark[]) {
		let common = 0;
		while (common < active.length && common < marks.length && active[common].eq(marks[common])) common++;
		for (let i = active.length - 1; i >= common; i--) value += marker(active[i], true);
		for (let i = common; i < marks.length; i++) value += marker(marks[i], false);
		active = marks;
	}

	content.forEach(child => {
		sync(child.marks);
		value += child.text ?? (child.type.name === 'break' ? '\n' : child.attrs.source);
	});
	sync([]);
	return value;
}

const paragraphs = new WeakMap<EditorNode, string>();

export function articleSource(doc: EditorNode): string {
	const lines: string[] = [];
	const numbers: number[] = [];
	doc.forEach(block => {
		const { kind, indent, lang } = block.attrs;
		let text = paragraphs.get(block);
		if (text == null) {
			text = inlineSource(block.content);
			paragraphs.set(block, text);
		}
		numbers.length = Math.min(numbers.length, indent + 1);
		if (kind !== 'ordered') numbers[indent] = 0;
		if (kind === 'ordered') numbers[indent] = (numbers[indent] ?? 0) + 1;
		const padding = '　'.repeat(indent);
		switch (kind) {
			case 'heading': lines.push(padding + '$[x3 ' + text + ']'); break;
			case 'subheading': lines.push(padding + '$[x2 ' + text + ']'); break;
			case 'bullet': lines.push(padding + '• ' + text); break;
			case 'ordered': lines.push(padding + numbers[indent] + '. ' + text); break;
			case 'quote': lines.push(text.split('\n').map(part => '> ' + part).join('\n')); break;
			case 'code': lines.push('\x60\x60\x60' + (lang ?? '') + '\n' + text + '\n\x60\x60\x60'); break;
			default: lines.push(padding + text);
		}
	});
	return lines.join('\n');
}

export function changeKind(kind: ArticleKind): Command {
	return (state, dispatch) => {
		const current = state.selection.$from.parent.attrs;
		const next = kind === current.kind ? 'paragraph' : kind;
		const indent = next === 'quote' || next === 'code' ? 0 : current.indent;
		return setBlockType(articleSchema.nodes.paragraph, { kind: next, indent })(state, dispatch);
	};
}

export function indentBlock(direction: number): Command {
	return (state, dispatch) => {
		const { from, to } = state.selection;
		const tr = state.tr;
		state.doc.nodesBetween(from, to, (node, pos) => {
			if (!node.isTextblock || ['quote', 'code'].includes(node.attrs.kind)) return;
			const indent = Math.min(4, Math.max(0, node.attrs.indent + direction));
			if (indent !== node.attrs.indent) tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent });
		});
		if (tr.docChanged) dispatch?.(tr.scrollIntoView());
		return tr.docChanged;
	};
}

const enter: Command = (state, dispatch) => {
	const block = state.selection.$from.parent;
	const kind = block.attrs.kind;
	if (kind === 'paragraph') return false;
	if (!block.content.size) return changeKind('paragraph')(state, dispatch);
	if (kind === 'code') {
		dispatch?.(state.tr.insertText('\n').scrollIntoView());
		return true;
	}
	return splitBlockAs(() => ({
		type: block.type,
		attrs: ['bullet', 'ordered', 'quote'].includes(kind) ? block.attrs : undefined,
	}))(state, dispatch);
};

export function articleState(source: string, link: () => void, save: () => void) {
	return EditorState.create({
		doc: articleDoc(source),
		plugins: [
			history(),
			keymap({
				'Mod-b': toggleMark(articleSchema.marks.bold),
				'Mod-i': toggleMark(articleSchema.marks.italic),
				'Mod-Shift-s': toggleMark(articleSchema.marks.strike),
				'Mod-k': () => { link(); return true; },
				'Mod-s': () => { save(); return true; },
				'Mod-z': undo,
				'Mod-y': redo,
				'Mod-Shift-z': redo,
				Enter: enter,
				Tab: (state, dispatch) => ['ordered', 'bullet'].includes(state.selection.$from.parent.attrs.kind) && indentBlock(1)(state, dispatch),
				'Shift-Tab': indentBlock(-1),
				Backspace: (state, dispatch) => state.selection.empty && state.selection.$from.parentOffset === 0 &&
					state.selection.$from.parent.attrs.kind !== 'paragraph' && changeKind('paragraph')(state, dispatch),
			}),
			keymap(baseKeymap),
		],
	});
}
