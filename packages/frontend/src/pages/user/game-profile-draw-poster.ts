/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Layout reference: https://github.com/stellasora-cafe/NoyaBox/blob/ed31e6cd423a4fcb33a835aa36c4cfb26d99df75/toolbox/tracker_share.go
// Render only the selected report. Never pass account or profile fields to canvas.
import { drawView, monogram } from './game-profile-draws.js';
import type { DrawPool, DrawView, Tile } from './game-profile-draws.js';
import { i18n } from '@/i18n.js';

const tilesPerPage = 36;
// At 2x, 36 tiles + four progress entries + 19 rows reach 3988px (20 rows exceed 4096).
export const rowsPerPage = 19;

export function pageCount(view: DrawView, album: boolean, details: boolean) {
	return Math.max(1, album ? Math.ceil(view.tiles.length / tilesPerPage) : 0, details ? Math.ceil(view.rows.length / rowsPerPage) : 0);
}

function scopeName(pool: DrawPool) {
	return pool.key > 0 && pool.key <= 4 ? i18n.tsx._gameProfile.draws.poolTitle({ name: pool.name }) : pool.name;
}

// All pools is an explicit preview choice. Intervals, outcomes and progress
// always belong to their source pool, even after merging the display order.
export function posterView(selected: DrawView, all?: DrawPool[]) {
	const pools = all ?? [selected.pool];
	let view = selected;
	if (all) {
		const results = { featured: 0, secondary: 0, off: 0, unknown: 0 };
		let total = 0;
		let unknown = 0;
		for (const pool of pools) {
			total += pool.total;
			unknown += pool.unknown;
			for (const key of ['featured', 'secondary', 'off', 'unknown'] as const) results[key] += pool.results[key];
		}
		const hits = { 4: pools.flatMap(p => p.hits[4]), 5: pools.flatMap(p => p.hits[5]) };
		hits[selected.stars].sort((a, b) => b.time - a.time);
		const first = hits[5][0];
		const candidates = pools.filter(p => p.hits[5][0]?.time === first?.time);
		const latest = first && candidates.length === 1 ? candidates[0].latest : undefined;
		view = drawView({
			key: 0, name: i18n.ts._gameProfile.draws.allPools, limited: false, total, unknown, hits, results, latest,
			pity: undefined, average: !unknown && hits[5].length ? (total / hits[5].length).toFixed(1) : undefined,
		}, selected.stars);
	}
	const progress = view.stars === 5 ? [1, 3, 2, 4].flatMap(key => {
		const pool = pools.find(p => p.key === key);
		return pool ? [{ name: scopeName(pool), pity: pool.pity }] : [];
	}) : [];
	const scale = view.rows.reduce((max, r) => Math.max(max, r.interval ?? 0), 0);
	return { ...view, name: scopeName(view.pool), progress, scale };
}

type PosterView = ReturnType<typeof posterView>;

export function posterPage(view: PosterView, album: boolean, details: boolean, page: number) {
	const tiles = album ? view.tiles.slice(page * tilesPerPage, (page + 1) * tilesPerPage) : [];
	const rows = details ? view.rows.slice(page * rowsPerPage, (page + 1) * rowsPerPage) : [];
	const albumHeight = tiles.length ? 44 + Math.ceil(tiles.length / 6) * 76 : 0;
	const progressHeight = Math.ceil(view.progress.length / 2) * 24;
	const listHeight = rows.length ? 52 + rows.length * 58 + progressHeight : 0;
	const height = 270 + (albumHeight && albumHeight + 12) + (listHeight && listHeight + 10);
	return { tiles, rows, albumHeight, progressHeight, listHeight, height };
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

const light = {
	ink: '#333b69', sub: '#515b7a', from: '#d8f7f7', to: '#f5edff',
	paper: '#f2f7fc', panel: '#ffffff', accent: '#087983', off: '#994622',
};
const dark = {
	ink: '#f3f4ff', sub: '#c7d4ed', from: '#193f4b', to: '#3d3659',
	paper: '#172036', panel: '#242f49', accent: '#75e3db', off: '#ffba99',
};
const prism = ['#53daca', '#70c8fa', '#ae9dfb', '#f9a4c3'];
const gold = ['#e4a341', '#ffda79'];
const blue = ['#63a6f6', '#77c4fa'];

export async function renderDrawCard(view: PosterView, album: boolean, details: boolean, page: number, isDark: boolean, signal: AbortSignal) {
	const { pool, stars, progress, scale } = view;
	const { tiles, rows, albumHeight, listHeight, progressHeight, height } = posterPage(view, album, details, page);
	const { ink, sub, from, to, paper, panel, accent, off } = isDark ? dark : light;
	const t = i18n.ts._gameProfile;
	const d = t.draws;
	const labels = i18n.tsx._gameProfile.draws;
	const star = stars === 5 ? d.five : d.four;
	const colors = stars === 5 ? prism : gold;
	const pulls = (count: number) => i18n.tsx._gameProfile.pullCount({ count });
	const latest = album && stars === 5 ? pool.latest : undefined;
	const sources = new Set([latest?.image, ...tiles.map(v => v.image), ...rows.map(v => v.image)]);
	const images = new Map<string, HTMLImageElement | null>();
	const pending = Array.from(sources);

	async function loadNext() {
		while (pending.length) {
			signal.throwIfAborted();
			const url = pending.pop();
			if (url) images.set(url, await load(url, signal));
		}
	}

	await Promise.all([waitForFonts(signal), ...Array.from({ length: Math.min(4, pending.length) }, loadNext)]);
	signal.throwIfAborted();

	return encodeCard(signal, canvas => {
		const width = 500;
		canvas.width = width * 2;
		canvas.height = height * 2;
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('Canvas unavailable');
		ctx.scale(2, 2);
		ctx.imageSmoothingQuality = 'high';

		function gradient(x: number, w: number, palette = colors) {
			const fill = ctx!.createLinearGradient(x, 0, x + w, 0);
			const stops = palette === prism ? [0, .34, .68, 1] : [0, 1];
			palette.forEach((color, i) => fill.addColorStop(stops[i], color));
			return fill;
		}

		function box(x: number, y: number, w: number, h: number, r: number, fill: string | CanvasGradient) {
			ctx!.fillStyle = fill;
			ctx!.beginPath();
			ctx!.roundRect(x, y, w, h, r);
			ctx!.fill();
		}

		function text(value: string, x: number, y: number, w: number, size: number, weight: number, color = ink, truncate = false) {
			ctx!.fillStyle = color;
			ctx!.font = weight + ' ' + size + 'px "Segoe UI", "Microsoft YaHei UI", "Open Sans", "Noto Sans CJK SC", "MiSans", sans-serif';
			if (truncate && ctx!.measureText(value).width > w) {
				const chars = Array.from(value).slice(0, 80);
				do {
					chars.pop();
					value = chars.join('') + '…';
				} while (chars.length && ctx!.measureText(value).width > w);
			}
			ctx!.fillText(value, x, y + size * 1.07, w);
		}

		function icon(item: Pick<Tile, 'id' | 'image' | 'name'>, x: number, y: number, size: number) {
			const radius = size * (item.id >= 200000 ? .2 : .5);
			box(x, y, size, size, radius, gradient(x, size));
			box(x + 2.5, y + 2.5, size - 5, size - 5, radius - 2.5, panel);
			const img = item.image && images.get(item.image);
			if (!img) {
				text(monogram(item.name), x + size * .29, y + size * .21, size * .6, size * .42, 700);
				return;
			}
			ctx!.save();
			ctx!.clip();
			const side = Math.min(img.width, img.height);
			ctx!.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, x + 2.5, y + 2.5, size - 5, size - 5);
			ctx!.restore();
		}

		ctx.fillStyle = paper;
		ctx.fillRect(0, 0, width, height);
		// Project the 116° gradient across both corners of the 500 × 215 banner.
		const slope = Math.tan(26 * Math.PI / 180);
		const span = (width + 215 * slope) / (1 + slope * slope);
		const wash = ctx.createLinearGradient(0, 0, span, span * slope);
		wash.addColorStop(0, from);
		wash.addColorStop(1, to);
		ctx.fillStyle = wash;
		ctx.fillRect(0, 0, width, 215);
		ctx.fillStyle = gradient(0, width, prism);
		ctx.fillRect(0, 0, width, 5);
		ctx.fillStyle = ink;
		ctx.globalAlpha = .021;
		for (let x = 0; x < width; x += 20) ctx.fillRect(x - .5, 5, 1, 111);
		for (let y = 15; y < 116; y += 20) ctx.fillRect(0, y - .5, width, 1);
		ctx.globalAlpha = .09;
		ctx.strokeStyle = ink;
		for (const diameter of [136, 187, 234]) {
			ctx.beginPath();
			ctx.arc(419, 59, (diameter - 1) / 2, 0, Math.PI * 2);
			ctx.stroke();
		}
		ctx.globalAlpha = .5;
		text('✦', 331, 22, 25, 19, 600, accent);
		ctx.globalAlpha = .45;
		text('✦', 465, 60, 23, 14, 600);
		ctx.globalAlpha = 1;
		text('✦   STELLA SORA    /    ' + view.name, 26, 21, 305, 13, 700, accent, true);
		text(t.game + '  ·  ' + t.pulls, 24, 43, 360, 26, 750);
		text('UID   ••••••', 27, 82, 220, 13, 600, sub);
		const pages = pageCount(view, album, details);
		if (pages > 1) text((page + 1) + ' / ' + pages, 252, 82, 114, 13, 600, sub);
		if (latest) {
			icon(latest, 387, 18, 68);
			text(labels.latestStar({ star }), 396, 87, 86, 12, 650, sub);
		} else {
			text('✦', 389, 16, 85, 62, 600, accent);
		}

		box(16, 116, 468, 108, 18, panel);
		const metrics = [[d.allPulls, String(pool.total)], [d.five, String(pool.hits[5].length)], [d.average, pool.average ?? '—'], [d.four, String(pool.hits[4].length)]];
		for (const [index, [name, value]] of metrics.entries()) {
			const x = 34 + index * 114;
			text(name, x, 129, 102, 13, 550, sub);
			if (index === 1 || index === 3) box(x + 36, 134, 20, 8, 4, gradient(x + 36, 20, index === 1 ? prism : gold));
			text(value, x, 148, 105, 24, 750);
		}
		const classified = Object.values(pool.results).reduce((sum, n) => sum + n, 0);
		if (classified && stars === 5) {
			const rates = (['featured', 'secondary', 'off', 'unknown'] as const).map(key => d[key] + '  ' + pool.results[key]);
			const prefix = classified < pool.hits[5].length ? d.limited + '   ' : '';
			text(prefix + rates.join('     '), 34, 190, 435, 14, 600, sub);
		} else {
			text(d.three, 34, 190, 36, 13, 550, sub);
			box(70, 195, 20, 8, 4, gradient(70, 20, blue));
		}

		let y = 236;
		if (tiles.length) {
			box(16, y, 468, albumHeight, 18, panel);
			text(labels.gallery({ star, count: tiles.length, total: view.tiles.length }), 32, y + 12, 430, 16, 700);
			for (const [index, tile] of tiles.entries()) {
				const x = 35 + index % 6 * 74;
				const top = y + 44 + Math.floor(index / 6) * 76;
				icon(tile, x, top, 54);
				const w = 19 + String(tile.count).length * 8;
				box(x + 59 - w, top + 38, w, 18, 8, '#414a71');
				text('×' + tile.count, x + 64 - w, top + 38, w - 5, 12, 700, '#ffffff');
			}
			y += albumHeight + 12;
		}
		if (rows.length) {
			box(16, y, 468, listHeight, 18, panel);
			const start = page * rowsPerPage;
			const heading = page ? labels.intervalPage({ star, start: start + 1, end: start + rows.length }) : labels.recent({ star, count: rows.length });
			text(heading, 32, y + 12, 260, 16, 700);
			if (scale) text('0 – ' + pulls(scale), 373, y + 14, 102, 13, 600, sub);
			for (const [i, p] of progress.entries()) {
				const value = p.pity == null ? d.unknown : pulls(p.pity);
				text(p.name + '  ' + d.carried + ' ' + value, 32 + i % 2 * 222, y + 41 + Math.floor(i / 2) * 24, 217, 13, 600, sub);
			}
			for (const [i, hit] of rows.entries()) {
				const top = y + progressHeight + 49 + i * 58;
				icon(hit, 32, top, 42);
				text(hit.name, 86, top, 108, 14, 650, ink, true);
				text(hit.banner, 196, top + 1, 150, 12, 500, sub, true);
				if (hit.result) {
					const color = hit.result === 'off' ? off : hit.result === 'unknown' ? sub : accent;
					const badge = hit.result === 'featured' ? 'UP' : hit.result === 'secondary' ? d.secondaryBadge : d[hit.result];
					text(badge, 349, top, 42, 13, 700, color);
				}
				const interval = hit.interval == null ? d.unknown : pulls(hit.interval);
				text((hit.first ? d.first + ' ' : '') + interval, 391, top, 87, 13, 700);
				if (hit.interval && scale) {
					const w = 378 * hit.interval / scale;
					ctx.globalAlpha = .08;
					box(86, top + 26, 378, 10, 5, ink);
					ctx.globalAlpha = 1;
					box(86, top + 26, w, 10, Math.min(w / 2, 5), gradient(86, w));
				}
			}
		}
		text('旅人营地 × NoyaBox', 26, height - 29, 218, 12, 550, sub);
		ctx.textAlign = 'right';
		text('StellaSora Café', width - 26, height - 29, 218, 12, 550, sub);
		images.clear();
	});
}

async function waitForFonts(signal: AbortSignal) {
	const fonts = window.document.fonts;
	if (!fonts || fonts.status === 'loaded') return;
	let timer: number | undefined;
	const timeout = new Promise<void>(resolve => {
		timer = window.setTimeout(resolve, 2000);
	});
	try {
		await Promise.race([fonts.ready, timeout]);
	} finally {
		window.clearTimeout(timer);
	}
	signal.throwIfAborted();
}

export async function encodeCard(signal: AbortSignal, draw: (canvas: HTMLCanvasElement) => void) {
	signal.throwIfAborted();
	const canvas = window.document.createElement('canvas');
	try {
		draw(canvas);
		const png = await new Promise<Blob>((resolve, reject) => {
			canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG unavailable')), 'image/png');
		});
		signal.throwIfAborted();
		return png;
	} finally {
		canvas.width = 0;
		canvas.height = 0;
	}
}
