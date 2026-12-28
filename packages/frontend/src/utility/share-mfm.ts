/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { getCustomEmojiImagePath, isCustomEmojiImagePath } from '@@/js/emoji-name.js';
import { displayAcct } from '@@/js/user.js';

const accent = '#00877f';
const ink = '#1c3852';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const closingPunctuation = /^[，。！？、；：…）】》」』”’]/u;

type Style = {
	bold?: boolean;
	italic?: boolean;
	strike?: boolean;
	quote?: boolean;
	center?: boolean;
	scale?: number;
	family?: string;
	color?: string;
	background?: string;
};

export type PosterRun = Style & { text: string; emoji?: string };

function functionStyle({ name, args }: mfm.MfmFn['props'], style: Style): Style {
	switch (name) {
		case 'x2':
		case 'x3':
		case 'x4':
			return { ...style, scale: Number(name[1]) };
		case 'font':
			return { ...style, family: ['serif', 'monospace', 'cursive', 'fantasy', 'emoji', 'math'].find(key => args[key]) };
		case 'fg':
		case 'bg': {
			const hex = typeof args.color === 'string' && /^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(args.color) ? args.color : 'f00';
			return { ...style, [name === 'fg' ? 'color' : 'background']: '#' + hex };
		}
		default:
			// Motion effects have no timeline in a still image. Preserve their contents.
			return style;
	}
}

// Keep a serializable, guest-visible representation for both drawing and the pre-export check.
// Code and plain nodes are never reparsed, even if they contain an emoji shortcode.
export function posterRuns(nodes: mfm.MfmNode[], host?: string | null, truncated = false): PosterRun[] {
	const runs: PosterRun[] = [];
	let cut = false;

	function lineBreak() {
		if (runs.length && !runs.at(-1)!.text.endsWith('\n')) runs.push({ text: '\n' });
	}

	function visit(children: mfm.MfmNode[], style: Style) {
		for (const node of children) {
			if (cut) break;
			const block = mfm.isMfmBlock(node);
			if (block) lineBreak();
			switch (node.type) {
				case 'text': {
					// A missing closing bracket makes the parser emit a text node, even for a hidden block.
					const stop = truncated ? node.props.text.search(/\$\[(?:blur|img|potentials)\b/) : -1;
					cut = stop >= 0;
					runs.push({ ...style, text: cut ? node.props.text.slice(0, stop) : node.props.text });
					break;
				}
				case 'emojiCode': {
					const path = getCustomEmojiImagePath(node.props.name, host);
					runs.push({ ...style, text: ':' + node.props.name + ':', emoji: isCustomEmojiImagePath(path) ? path : undefined });
					break;
				}
				case 'unicodeEmoji':
					runs.push({ ...style, text: node.props.emoji });
					break;
				case 'mention':
					runs.push({ ...style, color: accent, text: '@' + displayAcct(node.props) });
					break;
				case 'url':
				case 'hashtag':
					runs.push({ ...style, color: accent, text: node.type === 'url' ? node.props.url : '#' + node.props.hashtag });
					break;
				case 'link':
					visit(node.children, { ...style, color: accent });
					break;
				case 'blockCode':
				case 'inlineCode':
				case 'mathInline':
				case 'mathBlock':
					runs.push({ ...style, family: 'monospace', background: '#edf3f8', text: 'code' in node.props ? node.props.code : node.props.formula });
					break;
				case 'search':
					runs.push({ ...style, text: node.props.query });
					break;
				case 'small':
					visit(node.children, { ...style, scale: .8 });
					break;
				case 'bold':
				case 'italic':
				case 'strike':
				case 'quote':
				case 'center':
					visit(node.children, { ...style, [node.type]: true });
					break;
				case 'fn':
					if (node.props.name === 'img' || node.props.name === 'potentials') break;
					if (node.props.name === 'blur') runs.push({ ...style, text: '•••' });
					else visit(node.children, functionStyle(node.props, style));
					break;
				case 'plain':
					visit(node.children, style);
					break;
			}
			if (block) lineBreak();
		}
	}

	visit(nodes, {});
	while (runs.length && !runs[0].text.trimStart()) runs.shift();
	while (runs.length && !runs.at(-1)!.text.trimEnd()) runs.pop();
	if (runs.length) {
		runs[0].text = runs[0].text.trimStart();
		runs.at(-1)!.text = runs.at(-1)!.text.trimEnd();
	}
	return runs;
}

export const posterFont = (size: number, weight: number, family = '"MiSans", "Microsoft YaHei", sans-serif') => weight + ' ' + size + 'px ' + family;

type Glyph = {
	run: PosterRun;
	text: string;
	face: string;
	width: number;
	size: number;
	image?: HTMLImageElement;
};
type Row = { glyphs: Glyph[]; height: number };

// Lay out graphemes and images together. A wide emoji is a single, indivisible glyph.
// The height budget also bounds enlarged text and rows of stickers, not just line count.
export function layoutPosterText(ctx: CanvasRenderingContext2D, runs: PosterRun[], images: ReadonlyMap<string, HTMLImageElement | null>, width: number, lines: number, titleSize?: number) {
	const base = titleSize ?? 21;
	const lineHeight = titleSize ? 32 : 34;
	const maxHeight = lines * lineHeight;
	const rows: Row[] = [];
	const stickers = !titleSize && runs.length <= 6 && runs.every(r => r.emoji || !r.text.trim());
	const ellipsis: Glyph = { run: { text: '…' }, text: '…', face: posterFont(base, titleSize ? 700 : 500), width: base, size: base };
	let height = 0;
	let current: Glyph[] = [];
	let used = 0;

	function flush() {
		const h = Math.max(lineHeight, ...current.map(g => g.size + (titleSize ? 2 : 10)));
		if (height + h > maxHeight) {
			current = [];
			const last = rows.at(-1)!.glyphs;
			ctx.font = ellipsis.face;
			ellipsis.width = ctx.measureText(ellipsis.text).width;
			let total = last.reduce((sum, g) => sum + g.width, ellipsis.width + (last[0]?.run.quote ? 16 : 0));
			while (last.length && total > width) total -= last.pop()!.width;
			const end = last.at(-1);
			if (end && !end.image && end.face === ellipsis.face) ellipsis.run = end.run;
			last.push(ellipsis);
			return false;
		}
		rows.push({ glyphs: current, height: h });
		height += h;
		current = [];
		used = 0;
		return true;
	}

	function place(glyph: Glyph): boolean {
		if (glyph.text === '\n') return flush();
		if (current.length && used + glyph.width > width - (current[0].run.quote ? 16 : 0)) {
			// Move the preceding character with a closing punctuation mark if both fit.
			const tail: Glyph[] = [];
			if (closingPunctuation.test(glyph.text)) {
				let split = current.length;
				while (split > 1 && closingPunctuation.test(current[split - 1].text)) split--;
				if (split > 1 && current.slice(split - 1).reduce((sum, g) => sum + g.width, glyph.width) <= width - 16) {
					tail.push(...current.splice(split - 1));
				}
			}
			if (!flush()) return false;
			current = tail;
			used = tail.reduce((sum, g) => sum + g.width, 0);
		}
		current.push(glyph);
		used += glyph.width;
		return true;
	}

	outer: for (const run of runs) {
		const size = Math.round(base * (run.scale ?? 1));
		const face = (run.italic ? 'italic ' : '') + posterFont(size, run.bold ? 800 : titleSize ? 700 : 500, run.family);
		const image = run.emoji && images.get(run.emoji);
		if (image) {
			const ratio = image.naturalWidth / image.naturalHeight;
			const h = Math.min(titleSize ? 30 : stickers ? 76 : Math.min(100, size * 2), (width - 20) / ratio);
			if (!place({ run, face, image, text: '', size: h, width: h * ratio + 4 })) break;
		} else {
			ctx.font = face;
			for (const { segment } of graphemes.segment(run.text)) {
				if (!place({ run, face, text: segment, size, width: ctx.measureText(segment).width })) break outer;
			}
		}
	}
	if (current.length) flush();

	function draw(left: number, top: number, center = false) {
		ctx.save();
		ctx.textAlign = 'left';
		for (const row of rows) {
			const { glyphs, height: h } = row;
			const mid = top + h / 2;
			let x = left;
			if (glyphs[0]?.run.quote) {
				ctx.fillStyle = '#a1dbd6';
				ctx.fillRect(x, top, 4, h);
				x += 16;
			}
			if (center || glyphs[0]?.run.center) x += (width - (x - left) - glyphs.reduce((sum, g) => sum + g.width, 0)) / 2;
			for (let i = 0; i < glyphs.length; i++) {
				const { run, image, face, size } = glyphs[i];
				let { text, width: w } = glyphs[i];
				// Draw adjacent text in one operation so the browser shapes it as a word.
				while (!image && glyphs[i + 1]?.run === run) {
					text += glyphs[++i].text;
					w += glyphs[i].width;
				}
				if (run.background) {
					ctx.fillStyle = run.background;
					ctx.fillRect(x, mid - size / 2 - 3, w, size + 6);
				}
				if (image) {
					ctx.drawImage(image, x + 2, mid - size / 2, w - 4, size);
				} else {
					ctx.font = face;
					ctx.fillStyle = run.color ?? (run.quote ? '#507082' : ink);
					ctx.fillText(text, x, mid, w + 1);
				}
				if (run.strike) {
					ctx.fillStyle = run.color ?? ink;
					ctx.fillRect(x, mid, w, Math.max(1, size / 15));
				}
				x += w;
			}
			top += h;
		}
		ctx.restore();
	}

	return { height, draw };
}
