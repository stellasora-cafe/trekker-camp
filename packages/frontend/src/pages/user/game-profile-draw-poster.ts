/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { campLogo } from './game-profile.js';
import { monogram } from './game-profile-draws.js';
import type { DrawView, Tile } from './game-profile-draws.js';
import { i18n } from '@/i18n.js';

const tilesPerPage = 24;
const rowsPerPage = 16;

export function pageCount(view: DrawView, album: boolean, details: boolean) {
	return Math.max(1, album ? Math.ceil(view.tiles.length / tilesPerPage) : 0, details ? Math.ceil(view.rows.length / rowsPerPage) : 0);
}

async function load(url: string, signal: AbortSignal) {
	const img = new Image();
	img.crossOrigin = 'anonymous';
	const cancel = () => img.removeAttribute('src');
	const timer = window.setTimeout(cancel, 6000);
	signal.addEventListener('abort', cancel);
	try {
		img.src = url;
		await img.decode();
		return img;
	} catch {
		return null;
	} finally {
		window.clearTimeout(timer);
		signal.removeEventListener('abort', cancel);
	}
}

// One bounded 2x page at a time, even on 3x devices. No user identity, URLs,
// timestamps or surrounding profile DOM are drawn into the PNG.
export async function renderDrawCard(view: DrawView, album: boolean, details: boolean, page: number, signal: AbortSignal) {
	const { pool, stars, scale } = view;
	const t = i18n.ts._gameProfile;
	const d = t.draws;
	const pulls = (count: number) => i18n.tsx._gameProfile.pullCount({ count });
	const tiles = album ? view.tiles.slice(page * tilesPerPage, (page + 1) * tilesPerPage) : [];
	const rows = details ? view.rows.slice(page * rowsPerPage, (page + 1) * rowsPerPage) : [];
	const latest = album && stars === 5 ? pool.latest : undefined;
	const pending = details && !page && stars === 5 && (pool.limited || pool.key === 2 || pool.key === 4);
	const sources = new Set([campLogo, latest?.image, ...tiles.map(v => v.image), ...rows.map(v => v.image)]);
	const images = new Map<string, HTMLImageElement | null>();
	await Promise.all([
		...Array.from(sources, async url => {
			if (url) images.set(url, await load(url, signal));
		}),
		window.document.fonts.ready,
	]);
	signal.throwIfAborted();

	const width = 640;
	const albumHeight = tiles.length ? 64 + Math.ceil(tiles.length / 6) * 118 : 0;
	const listHeight = rows.length || pending ? 62 + (rows.length + Number(pending)) * 88 : 0;
	const height = 296 + albumHeight + listHeight + 112;
	const canvas = window.document.createElement('canvas');
	canvas.width = width * 2;
	canvas.height = height * 2;
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('Canvas unavailable');
	ctx.scale(2, 2);
	ctx.textBaseline = 'middle';
	const ink = '#343963';
	const muted = '#536584';
	const paper = '#ffffff';
	const teal = '#067781';
	const sky = '#0abec5';
	const light = '#ebf7fa';
	const colors = stars === 5 ? ['#f7a6cc', '#bc9eff', '#78befb', '#64e2d1'] : ['#efa646', '#ffda72'];

	function gradient(x: number, w: number, palette: string[]) {
		const fill = ctx!.createLinearGradient(x, 0, x + w, 0);
		palette.forEach((color, i) => fill.addColorStop(i / (palette.length - 1), color));
		return fill;
	}

	function box(x: number, y: number, w: number, h: number, r: number, fill: string | CanvasGradient) {
		ctx!.fillStyle = fill;
		ctx!.beginPath();
		ctx!.roundRect(x, y, w, h, r);
		ctx!.fill();
	}

	function text(value: string, x: number, y: number, w: number, size = 20, color = ink, align: CanvasTextAlign = 'left', weight = 700) {
		ctx!.fillStyle = color;
		ctx!.font = weight + ' ' + size + 'px "MiSans", "Microsoft YaHei", sans-serif';
		ctx!.textAlign = align;
		const chars = Array.from(value);
		while (chars.length > 1 && ctx!.measureText(value).width > w) {
			chars.pop();
			value = chars.join('') + '…';
		}
		ctx!.fillText(value, x, y, w);
	}

	function icon(item: Pick<Tile, 'image' | 'name'>, x: number, y: number, size: number, radius = 16) {
		box(x, y, size, size, radius, gradient(x, size, colors));
		box(x + 4, y + 4, size - 8, size - 8, radius - 4, paper);
		const img = item.image && images.get(item.image);
		if (!img) {
			text(monogram(item.name), x + size / 2, y + size / 2, size - 8, size * .43, ink, 'center');
			return;
		}
		ctx!.save();
		ctx!.clip();
		const side = Math.min(img.width, img.height);
		ctx!.drawImage(img, (img.width - side) / 2, (img.height - side) * .24, side, side, x + 4, y + 4, size - 8, size - 8);
		ctx!.restore();
	}

	box(0, 0, width, height, 0, light);
	box(0, 0, width, 284, 0, gradient(0, width, ['#e5fbf7', '#e6f3ff', '#f4eaff']));
	box(0, 0, width, 8, 0, gradient(0, width, colors));
	ctx.save();
	ctx.translate(532, 144);
	ctx.rotate(Math.PI / 4);
	for (const side of [156, 174, 230]) {
		ctx.strokeStyle = '#c6d6e6';
		ctx.strokeRect(-side / 2, -side / 2, side, side);
	}
	ctx.restore();

	text('✦  ' + t.game + '  /  ' + d.summary, 32, 43, 385, 20, teal);
	text(d.hidden, 608, 43, 175, 17, muted, 'right');
	text(pool.name, 32, 94, 426, 37);
	if (latest) {
		icon(latest, 486, 77, 98, 49);
		text(d.latest + ' · ' + latest.name, 535, 201, 182, 17, ink, 'center');
	} else {
		text('✦', 535, 143, 112, 86, sky, 'center');
	}
	const metrics = [[d.allPulls, String(pool.total)], ['5★', String(pool.hits[5].length)], [d.average, pool.average ?? '—']];
	for (const [index, [name, value]] of metrics.entries()) {
		const x = 32 + index * 145;
		text(name, x, 150, 142, 18, muted);
		text(value, x, 192, 140, 39);
	}
	const rates = [stars + '★  × ' + pool.hits[stars].length];
	if (pool.limited && stars === 5) {
		for (const key of ['featured', 'secondary', 'off', 'unknown'] as const) {
			if (pool.results[key]) rates.push(d[key] + '  ' + pool.results[key]);
		}
	}
	box(32, 230, 576, 40, 12, paper);
	text(rates.join('     /     '), 48, 251, 544, 18, teal);

	let y = 296;
	if (tiles.length) {
		box(16, y, 608, albumHeight - 12, 20, paper);
		text('✦  ' + d.album + '  ·  ' + stars + '★', 36, y + 32, 555, 22);
		for (const [index, item] of tiles.entries()) {
			const x = 36 + index % 6 * 96;
			const top = y + 58 + Math.floor(index / 6) * 118;
			icon(item, x, top, 84);
			box(x + 38, top + 59, 46, 25, 7, ink);
			text('×' + item.count, x + 61, top + 72, 42, 16, paper, 'center');
			text(item.name, x + 42, top + 100, 91, 16, ink, 'center');
		}
		y += albumHeight;
	}
	if (listHeight) {
		box(16, y, 608, listHeight - 8, 20, paper);
		text('✦  ' + d.intervals + '  ·  ' + stars + '★', 36, y + 31, 340, 22);
		text(d.scale + ' ' + pulls(scale), 602, y + 32, 210, 17, muted, 'right');
		y += 52;
		const lines = pending ? [undefined, ...rows] : rows;
		for (const hit of lines) {
			if (hit) icon(hit, 36, y + 8, 64);
			else text('◇', 68, y + 39, 60, 44, teal, 'center');
			const title = hit ? hit.name + (hit.result ? '   ·   ' + d[hit.result] : '') : d.pity;
			const subtitle = hit ? hit.banner : pool.limited ? d.sinceUp : d.sinceFive;
			text(title, 116, y + 18, 348, 20);
			text(subtitle + (hit?.first ? '  ·  ' + d.fromStart : ''), 116, y + 63, 480, 15, muted, 'left', 500);
			const count = hit ? hit.interval : pool.pity;
			text(count == null ? d.unknown : pulls(count), 602, y + 18, 135, 22, ink, 'right');
			box(116, y + 35, 486, 14, 5, light);
			if (count) {
				const w = 486 * count / scale;
				box(116, y + 35, w, 14, 5, hit ? gradient(116, w, colors) : sky);
			}
			y += 88;
		}
	}
	const footer = height - 112;
	const note = pool.unknown ? d.unknownNote : d.note;
	text(note, 32, footer + 16, 576, 14, muted, 'left', 500);
	const logo = images.get(campLogo);
	if (logo) ctx.drawImage(logo, 32, footer + 36, 174, 58);
	else text(i18n.ts._aboutCamp.name, 32, footer + 65, 220, 23);
	text(t.toolbox, 608, footer + 60, 300, 18, muted, 'right');
	text((page + 1) + ' / ' + pageCount(view, album, details), 608, footer + 86, 135, 16, teal, 'right');
	return new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG unavailable')), 'image/png');
	});
}
