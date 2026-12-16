/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { inlineImageToken } from '@@/js/mfm-inline-image.js';

export const articleLimit = 200000;
export const articleFileLimit = 100;
export type ArticleKind = 'paragraph' | 'heading' | 'subheading' | 'quote' | 'bullet' | 'ordered' | 'code';
export type ArticleBlock = {
	kind: ArticleKind;
	indent: number;
	number: number;
	nodes: mfm.MfmNode[];
};

// Keep multiline MFM constructs intact. Only top-level line breaks separate paragraphs.
export function articleBlocks(text: string): ArticleBlock[] {
	const result: ArticleBlock[] = [];
	const counters: number[] = [];
	let line: mfm.MfmNode[] = [];
	let open = false;

	function flush() {
		let kind: ArticleKind = 'paragraph';
		let indent = 0;
		let number = 1;
		const first = line[0];
		if (first?.type === 'text') {
			const prefix = /^(\u3000{0,4})(?:(• |(\d{1,6})\. ))?/.exec(first.props.text)!;
			indent = prefix[1].length;
			const ordinal = Number(prefix[3]);
			const numbered = prefix[3] && (ordinal === 1 || ordinal === (counters[indent] ?? 0) + 1) && String(ordinal) === prefix[3];
			if (numbered) {
				kind = 'ordered';
				number = ordinal;
			} else if (prefix[2] === '• ') {
				kind = 'bullet';
			}
			const skip = kind === 'paragraph' ? indent : prefix[0].length;
			if (skip) {
				const rest = first.props.text.slice(skip);
				if (rest) line[0] = mfm.TEXT(rest);
				else line.shift();
			}
		}
		const node = line[0];
		if (line.length === 1 && node.type === 'fn' && (node.props.name === 'x3' || node.props.name === 'x2') &&
			kind === 'paragraph' && Object.keys(node.props.args).length === 0) {
			kind = node.props.name === 'x3' ? 'heading' : 'subheading';
			line = node.children;
		}
		counters.length = Math.min(counters.length, indent + 1);
		counters[indent] = kind === 'ordered' ? number : 0;
		result.push({ kind, indent, number, nodes: line });
		line = [];
		open = false;
	}

	for (const node of mfm.parse(text)) {
		if (mfm.isMfmBlock(node)) {
			if (open) flush();
			counters.length = 0;
			if (node.type === 'quote') {
				result.push({ kind: 'quote', indent: 0, number: 1, nodes: node.children });
			} else {
				result.push({ kind: node.type === 'blockCode' ? 'code' : 'paragraph', indent: 0, number: 1, nodes: [node] });
			}
		} else if (node.type === 'text') {
			const parts = node.props.text.split('\n');
			for (let i = 0; i < parts.length; i++) {
				if (i > 0) flush();
				if (parts[i]) line.push(mfm.TEXT(parts[i]));
				open = true;
			}
		} else {
			open = true;
			line.push(node);
		}
	}
	if (open || !result.length) flush();
	return result;
}

export function articlePostId(block: ArticleBlock, origin: string): string | null {
	const node = block.nodes[0];
	if (block.kind !== 'paragraph' || block.nodes.length !== 1 || node.type !== 'url') return null;
	const prefix = origin + '/notes/';
	if (!node.props.url.startsWith(prefix)) return null;
	const id = node.props.url.slice(prefix.length);
	return /^[a-zA-Z0-9]+$/.test(id) ? id : null;
}

export function articleLink(value: string): string | null {
	try {
		const url = new URL(value);
		if (!['http:', 'https:'].includes(url.protocol)) return null;
		return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
	} catch {
		return null;
	}
}

const imageToken = /\$\[img (\d+)\]/g;

// Tag each occurrence by its source offset so examples in code and <plain> stay literal.
export function articleImages(text: string): Map<number, number> {
	const positions = new Map<number, number>();
	if (!text.includes('$[img ')) return positions;
	const tagged = text.replace(imageToken, (_, _digits, offset: number) => inlineImageToken(offset));
	mfm.inspect(mfm.parse(tagged), node => {
		if (node.type !== 'fn' || node.props.name !== 'img' || node.children.length !== 1 || node.children[0].type !== 'text') return;
		const offset = Number(node.children[0].props.text);
		if (text.startsWith('$[img ', offset)) positions.set(offset, parseInt(text.slice(offset + 6), 10));
	});
	return positions;
}

export function remapArticleImages(text: string, map: (n: number) => number | null, positions = articleImages(text)) {
	return text.replace(imageToken, (original, _digits, offset: number) => {
		const n = positions.get(offset);
		if (n == null) return original;
		const next = map(n);
		return next == null ? '' : next === n ? original : inlineImageToken(next);
	});
}

export function draftSnippet(text: string): string {
	let snippet = '';

	function collect(nodes: mfm.MfmNode[]) {
		for (const node of nodes) {
			if (snippet.length >= 160) return;
			if (node.type === 'fn' && (node.props.name === 'img' || node.props.name === 'potentials')) continue;
			if (node.type === 'text') snippet += node.props.text;
			else if (node.type === 'inlineCode' || node.type === 'blockCode') snippet += node.props.code;
			else if (node.children?.length) collect(node.children);
			else snippet += mfm.toString(node);
		}
	}

	collect(mfm.parse(text.slice(0, 640)));
	// A short draft preview may end inside an unfinished reference.
	return snippet.split('$[potentials')[0].replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function articleCount(value: string): number {
	return Array.from(value).length;
}
