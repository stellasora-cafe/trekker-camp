/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { encodeQRCore } from 'etiket/qr';
import type { entities } from 'misskey-js';
import { url } from '@@/js/config.js';
import { displayAcct } from '@@/js/user.js';
import type { ShareTarget } from '@/utility/share.js';
import { i18n } from '@/i18n.js';
import { encodeShareImage } from '@/utility/share-image.js';

export type SharePoster = {
	kind: ShareTarget['kind'];
	url: string;
	title: string;
	text?: string;
	author?: string;
	avatar?: string;
	image?: string;
	qrUrl?: string;
};

function plainText(source: string): string {
	function flatten(nodes: mfm.MfmNode[]): string {
		return nodes.map((node): string => {
			if (node.type === 'text') return node.props.text;
			if (node.type === 'inlineCode' || node.type === 'blockCode') return node.props.code;
			if (node.type === 'mention') return '@' + displayAcct(node.props);
			if (node.type === 'fn' && ['img', 'potentials'].includes(node.props.name)) return '';
			if (node.children?.length) return flatten(node.children);
			return mfm.toString(node);
		}).join('');
	}

	// An article can be 200k characters long. Never parse its entire body for a preview.
	const excerpt = flatten(mfm.parse(source.slice(0, 2048))).split('$[potentials')[0];
	return excerpt.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function imageUrl(src?: string | null): string | undefined {
	if (!src) return;
	try {
		const parsed = new URL(src, url);
		if (parsed.username || parsed.password) return;
		if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && parsed.origin === url)) return parsed.href;
	} catch {
		// Broken media should not prevent sharing the rest of a post.
	}
	return undefined;
}

/** Accept only the response to an anonymous lookup. Never expand quoted posts or replies. */
export function notePoster(note: entities.Note, link: string): SharePoster | null {
	if ((note.visibility !== 'public' && note.visibility !== 'home') || note.deletedAt || note.isHidden ||
		note.user.requireSigninToViewContents || note.channel?.isSensitive || (note.channelId && !note.channel)) return null;

	const model: SharePoster = {
		kind: 'note',
		url: link,
		title: note.user.name?.trim() || note.user.username,
		author: '@' + displayAcct(note.user),
		avatar: imageUrl(note.user.avatarUrl),
	};
	if (note.cw != null) return { ...model, text: plainText(note.cw) || i18n.ts.sensitive };

	const article = note.article;
	const file = note.files?.find(f => f.isSensitive === false &&
		(!article?.coverId || f.id === article.coverId) && /^image\/(?:png|jpeg|webp|avif|gif)$/i.test(f.type));
	const text = plainText(article?.intro ?? note.text ?? article?.body ?? '');
	return {
		...model,
		title: article?.title ?? model.title,
		text: text || (note.poll ? i18n.ts.poll : undefined),
		image: imageUrl(file?.thumbnailUrl ?? file?.url),
	};
}

async function loadImage(src?: string): Promise<HTMLImageElement | null> {
	const safe = imageUrl(src);
	if (!safe) return null;
	const image = new Image();
	image.crossOrigin = 'anonymous';
	image.referrerPolicy = 'no-referrer';
	const timeout = window.setTimeout(() => image.removeAttribute('src'), 6000);
	try {
		image.src = safe;
		await image.decode();
		return image.naturalWidth && image.naturalHeight ? image : null;
	} catch {
		return null;
	} finally {
		window.clearTimeout(timeout);
	}
}

const ink = '#1c3852';
const muted = '#507082';
const mint = '#36b7a4';
const font = (size: number, weight: number) => weight + ' ' + size + 'px "MiSans", "Microsoft YaHei", sans-serif';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const closingPunctuation = /^[，。！？、；：…）】》」』”’]/u;

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number, limit: number): string[] {
	const lines: string[] = [];
	let line: string[] = [];
	for (const { segment } of graphemes.segment(text.trim())) {
		if (segment === '\n' || ctx.measureText(line.join('') + segment).width > width) {
			if (lines.length === limit - 1) {
				while (line.length && ctx.measureText(line.join('') + '…').width > width) line.pop();
				return [...lines, line.join('').trimEnd() + '…'];
			}
			// Keep closing punctuation with its preceding grapheme on automatic wraps.
			let split = line.length;
			if (closingPunctuation.test(segment)) {
				while (split > 1 && closingPunctuation.test(line[split - 1])) split--;
				if (split > 1) split--;
				if (ctx.measureText(line.slice(split).join('') + segment).width > width) split = line.length;
			}
			lines.push(line.slice(0, split).join(''));
			line = line.slice(split);
			if (segment === '\n') continue;
		}
		line.push(segment);
	}
	if (line.length) lines.push(line.join(''));
	return lines;
}

// Align each module to physical pixels and keep a four-module quiet zone on all sides.
function drawQr(ctx: CanvasRenderingContext2D, value: string, cx: number, cy: number, size: number) {
	const modules = encodeQRCore(value, { ecLevel: 'M', boostEcc: true });
	const step = Math.floor(size * 2 / (modules.length + 8));
	const offset = Math.floor(modules.length * step / 2);
	ctx.save();
	ctx.resetTransform();
	ctx.fillStyle = '#ffffff';
	ctx.fillRect(cx * 2 - size, cy * 2 - size, size * 2, size * 2);
	ctx.fillStyle = '#102d44';
	modules.forEach((row, y) => row.forEach((dark, x) => {
		if (dark) ctx.fillRect(cx * 2 - offset + x * step, cy * 2 - offset + y * step, step, step);
	}));
	ctx.restore();
}

export async function renderSharePoster(model: SharePoster): Promise<Blob> {
	const profile = model.kind === 'profile';
	const post = model.kind === 'note';
	const [logo, avatar, image] = await Promise.all([
		loadImage('/client-assets/trekker-camp/branding/wordmark-dark-v1.png'),
		loadImage(model.avatar),
		loadImage(profile ? undefined : model.image),
	]);
	const canvas = window.document.createElement('canvas');
	const context = canvas.getContext('2d');
	if (!context) throw new Error('Canvas unavailable');
	const ctx = context;
	const width = 576;
	const cx = width / 2;
	const frame = post ? 12 : 22;
	const pad = post ? 38 : 54;
	const body = width - pad * 2;
	const identity = !!(model.avatar || model.author);
	const titleX = identity ? pad + 82 : pad;
	const titleFont = font(profile ? 30 : 24, 700);
	ctx.font = titleFont;
	const titleWidth = profile ? body : width - titleX - pad - (post ? 0 : 26);
	const title = wrap(ctx, model.title, titleWidth, profile ? 1 : 2);
	const authorFont = font(profile ? 19 : 16, 500);
	ctx.font = authorFont;
	const [author] = wrap(ctx, model.author ?? '', titleWidth, 1);
	ctx.font = font(21, 500);
	const maxLines = (image ? 7 : 13) + (post ? 4 : 0);
	const lines = wrap(ctx, model.text ?? '', body, maxLines);
	const mediaHeight = image ? Math.min(434, Math.max(124, Math.round(body * image.naturalHeight / image.naturalWidth))) : 0;
	const header = Math.max(identity ? 64 : 0, title.length * 32 + (author ? 26 : 0));
	const textY = pad + header + 22;
	const imageY = textY + (lines.length ? lines.length * 34 + 18 : 0);
	const footer = imageY + mediaHeight + (image ? (post ? 14 : 25) : 0);
	const height = profile ? 800 : footer + (post ? 54 : 178);
	canvas.width = width * 2;
	canvas.height = height * 2;
	ctx.scale(2, 2);
	ctx.textBaseline = 'middle';

	function box(x: number, y: number, w: number, h: number, radius: number, color: string) {
		ctx.beginPath();
		ctx.roundRect(x, y, w, h, radius);
		ctx.fillStyle = color;
		ctx.fill();
	}

	function label(text: string, x: number, y: number, face: string, color = ink, align: CanvasTextAlign = 'left') {
		ctx.font = face;
		ctx.fillStyle = color;
		ctx.textAlign = align;
		ctx.fillText(text, x, y);
	}

	function spark(x: number, y: number, size: number, color: string) {
		ctx.save();
		ctx.translate(x, y);
		ctx.beginPath();
		ctx.moveTo(0, -size);
		for (let i = 0; i < 4; i++) {
			ctx.quadraticCurveTo(size * .12, -size * .12, size, 0);
			ctx.rotate(Math.PI / 2);
		}
		ctx.fillStyle = color;
		ctx.fill();
		ctx.restore();
	}

	function cover(img: HTMLImageElement, x: number, y: number, w: number, h: number, radius: number) {
		ctx.save();
		ctx.beginPath();
		ctx.roundRect(x, y, w, h, radius);
		ctx.clip();
		const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
		const dw = img.naturalWidth * scale;
		const dh = img.naturalHeight * scale;
		ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
		ctx.restore();
	}

	function portrait(x: number, y: number, r: number) {
		box(x - r, y - r, r * 2, r * 2, r, '#def5ec');
		if (avatar) cover(avatar, x - r, y - r, r * 2, r * 2, r);
		else spark(x, y, r * .56, mint);
	}

	function wordmark(x: number, y: number, w = 156) {
		if (logo) ctx.drawImage(logo, x, y, w, w / 3);
		else label(i18n.ts._aboutCamp.name, x + w / 2, y + w / 6, font(Math.round(w * .16), 750), ink, 'center');
	}

	const sky = ctx.createLinearGradient(0, 0, width, height);
	sky.addColorStop(0, '#cbe6fb');
	sky.addColorStop(.46, '#ecf8f6');
	sky.addColorStop(1, '#a8e7d6');
	ctx.fillStyle = sky;
	ctx.fillRect(0, 0, width, height);
	box(frame, frame, width - frame * 2, height - frame * 2, post ? 20 : 28, '#ffffff');
	const target = model.qrUrl ?? model.url;
	const t = i18n.ts._qr;

	if (profile) {
		spark(cx - 104, 130, 15, mint);
		spark(cx + 86, 80, 11, '#ffc453');
		spark(cx + 108, 105, 7, '#8bc6e4');
		portrait(cx, 114, 58);
		label(title[0] ?? '', cx, 212, titleFont, ink, 'center');
		if (author) label(author, cx, 250, authorFont, muted, 'center');
		box(cx - 177, 288, 354, 354, 24, '#d2f1e9');
		box(cx - 174, 291, 348, 348, 21, '#ffffff');
		drawQr(ctx, target, cx, 465, 336);
		label(t.scanProfile, cx, 670, font(17, 500), muted, 'center');
		wordmark(cx - 78, 700);
	} else {
		if (!post) {
			spark(width - pad - 5, pad + 8, 11, mint);
			spark(width - pad + 6, pad + 23, 6, '#ffc453');
		}
		if (identity) portrait(pad + 32, pad + 32, 32);
		const top = pad + (header - title.length * 32 - (author ? 26 : 0)) / 2;
		title.forEach((line, i) => label(line, titleX, top + i * 32 + 16, titleFont));
		if (author) label(author, titleX, top + title.length * 32 + 14, authorFont, muted);
		lines.forEach((line, i) => label(line, pad, textY + i * 34 + 16, font(21, 500)));
		if (image) cover(image, pad, imageY, body, mediaHeight, 16);
		if (post) {
			ctx.globalAlpha = .68;
			wordmark(width - pad - 72, footer, 72);
		} else {
			box(pad, footer, body, 1, 0, '#dcebea');
			wordmark(pad, footer + 34);
			label(t.scanContent, pad, footer + 110, font(16, 500), muted);
			drawQr(ctx, target, width - pad - 56, footer + 78, 124);
		}
	}

	return encodeShareImage(canvas);
}
