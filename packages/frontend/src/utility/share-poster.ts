/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { encodeQRCore } from 'etiket/qr';
import type { entities } from 'misskey-js';
import { url } from '@@/js/config.js';
import { displayAcct } from '@@/js/user.js';
import type { ProfilePreview } from '@/pages/user/game-profile.js';
import { notePreview } from '@/utility/article-link.js';
import { gameProfilePrefix } from '@/utility/game-profile-link.js';
import type { GameProfileLink } from '@/utility/game-profile-link.js';
import { layoutPosterText, posterFont as font, posterRuns } from '@/utility/share-mfm.js';
import type { PosterRun } from '@/utility/share-mfm.js';
import type { ShareTarget } from '@/utility/share.js';
import { i18n } from '@/i18n.js';
import { encodeShareImage } from '@/utility/share-image.js';

export type SharePoster = {
	kind: ShareTarget['kind'];
	url: string;
	title: string;
	host?: string;
	text?: string;
	runs?: PosterRun[];
	gameProfile?: { link: GameProfileLink; view?: ProfilePreview; failed?: boolean };
	author?: string;
	avatar?: string;
	image?: string;
	qrUrl?: string;
};

// Articles can be 200k characters long. Parse only a bounded excerpt for the poster.
const excerptLength = 2048;

function excerptRuns(source: string, host?: string | null): PosterRun[] {
	const text = source.slice(0, excerptLength).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
	return posterRuns(mfm.parse(text), host, source.length > excerptLength);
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
		host: note.user.host ?? undefined,
		author: '@' + displayAcct(note.user),
		avatar: imageUrl(note.user.avatarUrl),
	};
	const article = note.article;
	let text = note.cw ?? article?.intro ?? note.text ?? article?.body ?? '';
	// Never expand a URL in a warning, a redacted block, or a truncated excerpt.
	if (note.cw == null && !article && text.length <= excerptLength && text.includes(gameProfilePrefix) && !/\$\[(?:blur|img|potentials)\b/.test(text)) {
		text = text.trim();
		const preview = notePreview(text);
		if (preview.gameProfile) {
			model.gameProfile = { link: preview.gameProfile };
			if (text.endsWith(url + preview.gameProfile.path)) text = preview.displayText ?? '';
		}
	}
	const runs = excerptRuns(text, note.user.host);
	if (runs.length) {
		model.runs = runs;
		model.text = runs.map(r => r.text).join('');
	}
	if (note.cw != null) return { ...model, text: model.text || i18n.ts.sensitive };

	const file = note.files?.find(f => f.isSensitive === false &&
		(!article?.coverId || f.id === article.coverId) && /^image\/(?:png|jpeg|webp|avif|gif)$/i.test(f.type));
	return {
		...model,
		title: article?.title ?? model.title,
		text: model.text || (note.poll ? i18n.ts.poll : undefined),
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
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function singleLine(ctx: CanvasRenderingContext2D, text: string, width: number): string {
	const value = text.replace(/\s+/g, ' ').trim();
	if (ctx.measureText(value).width <= width) return value;
	let result = '';
	for (const { segment } of graphemes.segment(value)) {
		if (ctx.measureText(result + segment + '…').width > width) break;
		result += segment;
	}
	return result + '…';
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
	const card = model.gameProfile;
	const player = card?.view;
	const titleRuns = posterRuns(mfm.parseSimple(model.title), model.host);
	const runs = model.runs ?? (post ? [{ text: model.text ?? '' }] : excerptRuns(model.text ?? ''));
	// One decode per shortcode, bounded even for a pasted emoji catalogue.
	const emojiUrls = new Set([...titleRuns, ...runs].flatMap(run => run.emoji ? [run.emoji] : []));
	const emojis = new Map<string, HTMLImageElement | null>();
	const [logo, avatar, image, icon, border, scene] = await Promise.all([
		loadImage('/client-assets/trekker-camp/branding/wordmark-dark-v1.png'),
		loadImage(model.avatar),
		loadImage(profile ? undefined : model.image),
		loadImage(player?.avatar),
		loadImage(player?.frame),
		loadImage(player?.showCard),
		Promise.all([...emojiUrls].slice(0, 32).map(async path => emojis.set(path, await loadImage(path)))),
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
	const titleWidth = profile ? body : width - titleX - pad - (post ? 0 : 26);
	const title = layoutPosterText(ctx, titleRuns, emojis, titleWidth, profile ? 1 : 2, profile ? 30 : 24);
	const authorFont = font(profile ? 19 : 16, 500);
	ctx.font = authorFont;
	const author = singleLine(ctx, model.author ?? '', titleWidth);
	const maxLines = (image ? 7 : 13) + (post ? 4 : 0) - (card ? 4 : 0);
	const content = layoutPosterText(ctx, runs, emojis, body, maxLines);
	const mediaHeight = image ? Math.min(434, Math.max(124, Math.round(body * image.naturalHeight / image.naturalWidth))) : 0;
	const header = Math.max(identity ? 64 : 0, title.height + (author ? 26 : 0));
	const textY = pad + header + 22;
	const cardY = textY + (content.height ? content.height + 18 : 0);
	const cardHeight = player ? 158 : 96;
	const imageY = cardY + (card ? cardHeight + 18 : 0);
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

	function drawCard() {
		const g = i18n.ts._gameProfile;
		const left = pad + 20;
		const right = pad + body - 20;
		const heading = cardY + 27;
		box(pad, cardY, body, cardHeight, 18, '#c8e4e6');
		box(pad + 1, cardY + 1, body - 2, cardHeight - 2, 17, '#f6fbfc');
		if (scene) {
			ctx.save();
			ctx.globalAlpha = .22;
			cover(scene, right - 191, cardY + 1, 210, cardHeight - 2, 17);
			const fade = ctx.createLinearGradient(right - 191, 0, right, 0);
			fade.addColorStop(0, '#f6fbfc');
			fade.addColorStop(1, '#f6fbfc00');
			ctx.globalAlpha = 1;
			ctx.fillStyle = fade;
			ctx.fillRect(right - 191, cardY + 1, 191, cardHeight - 2);
			ctx.restore();
		}
		spark(left + 9, heading, 10, mint);
		label(g.title, left + 28, heading, font(17, 700), muted);
		if (!player) {
			label(card?.failed ? g.failed : g.unavailable, left, cardY + 65, font(18, 500), muted);
			return;
		}
		if (player.region) label(player.region, right, heading, font(16, 600), muted, 'right');
		const mid = cardY + 96;
		if (icon) {
			cover(icon, left + 4, mid - 36, 72, 72, 7);
			if (border) ctx.drawImage(border, left - 5, mid - 45, 90, 90);
		}
		const x = left + (icon ? 98 : 0);
		const w = right - x;
		const level = player.level == null ? '' : 'Lv.' + player.level;
		ctx.font = font(16, 700);
		const badge = level ? Math.ceil(ctx.measureText(level).width) + 22 : 0;
		const nameY = mid - (player.appellation ? 15 : 0) - (player.description ? 15 : 0);
		ctx.font = font(24, 750);
		const name = singleLine(ctx, player.nickname || g.game, w - badge - 10);
		label(name, x, nameY, ctx.font);
		if (level) {
			const start = x + Math.ceil(ctx.measureText(name).width) + 10;
			box(start, nameY - 13, badge, 26, 13, '#d6f4ee');
			label(level, start + badge / 2, nameY, font(16, 700), '#007a75', 'center');
		}
		if (player.appellation) {
			ctx.font = font(18, 600);
			label(singleLine(ctx, player.appellation, w), x, nameY + 31, ctx.font, '#00877f');
		}
		if (player.description) {
			ctx.font = font(17, 500);
			label(singleLine(ctx, player.description, w), x, mid + (mid - nameY) + 2, ctx.font, muted);
		}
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
		title.draw(pad, 196, true);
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
		const top = pad + (header - title.height - (author ? 26 : 0)) / 2;
		title.draw(titleX, top);
		if (author) label(author, titleX, top + title.height + 14, authorFont, muted);
		content.draw(pad, textY);
		if (card) drawCard();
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
