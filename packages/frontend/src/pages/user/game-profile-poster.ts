/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { campLogo, noyaBoxIcon } from './game-profile.js';
import type { Portrait } from './game-profile.js';
import { i18n } from '@/i18n.js';
import { encodeShareImage } from '@/utility/share-image.js';

async function load(url: string): Promise<HTMLImageElement | null> {
	const img = new Image();
	img.crossOrigin = 'anonymous';
	img.src = url;
	try {
		await img.decode();
		return img;
	} catch {
		return null;
	}
}

// Draw only the explicit public projection, never a screenshot of the surrounding account UI.
export async function renderPoster(model: Portrait): Promise<Blob> {
	const t = i18n.ts._gameProfile;
	const images = new Map<string, HTMLImageElement | null>();
	const sources = [campLogo, noyaBoxIcon, model.avatar, model.frame, model.showCard, ...model.members.map(m => m?.image), ...model.titles.flatMap(b => [b.url, ...b.hearts])];
	await Promise.all(Array.from(new Set(sources), async path => {
		if (path) images.set(path, await load(path));
	}));
	const canvas = window.document.createElement('canvas');
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('Canvas unavailable');
	const width = 720;
	const pad = 32;
	const body = width - pad * 2;
	const ink = '#203a63';
	const blue = '#336796';
	const paper = '#ffffff';
	const gold = '#f9dd8b';
	const font = (size: number, weight = 650) => weight + ' ' + size + 'px "MiSans", "Microsoft YaHei", sans-serif';
	const name = model.nickname || model.appellation;
	const identity = name || model.avatar || model.level != null;
	const titleRows = Math.ceil(Math.max(0, model.titles.length - 3) / 4) + Number(model.titles.length > 0);
	const lines: string[] = [];
	ctx.font = font(20, 500);
	let line = '';
	for (const char of (model.signature ?? '').trim()) {
		if (lines.length === 5) {
			lines[4] += '…';
			break;
		}
		if (char === '\n' || ctx.measureText(line + char).width > body - 64) {
			lines.push(line);
			line = '';
		}
		if (char !== '\n') line += char;
	}
	if (line) lines.push(line);
	const height = 98 + (identity ? 126 : 0) + titleRows * 72 + (lines.length ? lines.length * 30 + 48 : 0)
		+ (model.members.length ? 382 : 0) + (model.total != null ? 48 : 0) + 100;
	canvas.width = width * 2;
	canvas.height = height * 2;
	ctx.scale(2, 2);
	ctx.textBaseline = 'middle';

	function rect(x: number, y: number, w: number, h: number, radius: number, fill: string) {
		ctx!.fillStyle = fill;
		ctx!.beginPath();
		ctx!.roundRect(x, y, w, h, radius);
		ctx!.fill();
	}

	function label(text: string, x: number, y: number, max: number, size: number, color = ink, align: CanvasTextAlign = 'left', weight = 650) {
		ctx!.fillStyle = color;
		ctx!.textAlign = align;
		ctx!.font = font(size, weight);
		ctx!.fillText(text, x, y, max);
	}

	function picture(src: string | undefined, x: number, y: number, w: number, h: number, radius = 0, contain = false) {
		const img = src && images.get(src);
		if (!img) return false;
		ctx!.save();
		ctx!.beginPath();
		ctx!.roundRect(x, y, w, h, radius);
		ctx!.clip();
		const k = (contain ? Math.min : Math.max)(w / img.width, h / img.height);
		ctx!.drawImage(img, x + (w - img.width * k) / 2, y + (h - img.height * k) / 2, img.width * k, img.height * k);
		ctx!.restore();
		return true;
	}

	const sky = ctx.createLinearGradient(0, 0, width, height);
	sky.addColorStop(0, '#e1f3fc');
	sky.addColorStop(.55, '#fbfdfd');
	sky.addColorStop(1, '#cef5e9');
	if (picture(model.showCard, 400, 0, 320, 390, 24)) {
		ctx.globalCompositeOperation = 'destination-in';
		const fade = ctx.createLinearGradient(0, 200, 0, 390);
		fade.addColorStop(0, '#ffffff33');
		fade.addColorStop(1, '#ffffff00');
		ctx.fillStyle = fade;
		ctx.fillRect(0, 0, width, height);
		const edge = ctx.createLinearGradient(400, 0, 520, 0);
		edge.addColorStop(0, '#ffffff00');
		edge.addColorStop(1, '#ffffff');
		ctx.fillStyle = edge;
		ctx.fillRect(0, 0, width, height);
	}
	ctx.globalCompositeOperation = 'destination-over';
	ctx.fillStyle = sky;
	ctx.fillRect(0, 0, width, height);
	ctx.globalCompositeOperation = 'source-over';
	rect(0, 0, width, 68, 0, ink);
	label('✦', pad, 35, 32, 30, gold);
	label(model.region ?? t.title, pad + 42, 35, body * .48, 24, paper);
	if (model.uid) label(t.field.uid + ' ' + model.uid, width - pad, 35, body * .46, 21, paper, 'right');

	let y = 98;
	if (identity) {
		const hasAvatar = !!model.avatar || model.level != null;
		const x = hasAvatar ? pad + 132 : pad;
		if (hasAvatar) {
			rect(pad - 3, y - 3, 104, 104, 22, paper);
			if (!picture(model.avatar, pad, y, 98, 98, 19)) label('✦', pad + 49, y + 46, 84, 48, blue, 'center');
			picture(model.frame, pad - 13, y - 13, 124, 124, 0, true);
			if (model.level != null) {
				rect(pad + 9, y + 78, 80, 30, 15, ink);
				label('Lv.' + model.level, pad + 49, y + 94, 66, 17, gold, 'center');
			}
		}
		if (name) label(name, x, y + (model.nickname && model.appellation ? 30 : 48), width - x - pad, 38);
		if (model.nickname && model.appellation) label(model.appellation, x, y + 78, width - x - pad, 22, blue);
		y += 126;
	}
	for (const [index, badge] of model.titles.entries()) {
		const wide = index === 0 && badge.slot === 0;
		const w = wide ? 318 : 148;
		const x = index === 0 ? pad : index <= 2 ? pad + 336 + (index - 1) * 168 : pad + (index - 3) % 4 * 168;
		if (picture(badge.url, x, y, w, 68, 0, true)) {
			const start = x + (wide ? 44 : 14);
			if (badge.hearts.length && badge.hearts.every(icon => images.get(icon))) {
				badge.hearts.forEach((icon, j) => picture(icon, start + j * 19, y - 3, 19, 18, 0, true));
			} else if (badge.grade) {
				rect(start, y - 3, 64, 20, 6, paper);
				label('Lv.' + badge.grade, start + 32, y + 7, 58, 15, ink, 'center');
			}
		} else {
			rect(x, y, w, 48, 12, paper);
			label(badge.label, x + w / 2, y + 24, w - 16, 18, blue, 'center');
		}
		if (index === 2 || (index > 2 && (index - 2) % 4 === 0) || index === model.titles.length - 1) y += 72;
	}
	if (lines.length) {
		rect(pad, y, body, lines.length * 30 + 24, 12, paper);
		rect(pad, y, 5, lines.length * 30 + 24, 3, '#59b5ae');
		lines.forEach((value, i) => label(value, pad + 24, y + 28 + i * 30, body - 48, 20, ink, 'left', 500));
		y += lines.length * 30 + 48;
	}
	if (model.members.length) {
		label(t.team, pad, y + 14, body, 20);
		y += 44;
		for (const [index, member] of model.members.entries()) {
			const x = pad + index * 224;
			rect(x, y, 208, 312, 16, paper);
			if (!member) {
				label('—', x + 104, y + 156, 130, 36, blue, 'center');
				continue;
			}
			if (!picture(member.image, x + 4, y + 4, 200, 264, 12)) label('✦', x + 104, y + 136, 104, 48, blue, 'center');
			if (member.level != null) {
				rect(x, y, 80, 32, 10, ink);
				label('Lv.' + member.level, x + 40, y + 17, 66, 17, gold, 'center');
			}
			label(member.name, x + 104, y + 291, 188, 19, ink, 'center');
		}
		y += 338;
	}
	if (model.total != null) {
		label(t.field.stats, pad, y + 14, body / 2, 20);
		label(i18n.tsx._gameProfile.pullCount({ count: model.total }), width - pad, y + 14, body / 2, 21, blue, 'right');
	}
	rect(pad, height - 96, body, 1, 0, '#bddddf');
	if (!picture(campLogo, pad, height - 80, 180, 62, 0, true)) {
		label(i18n.ts._aboutCamp.name, pad, height - 48, 220, 25, ink);
	}
	const markWidth = picture(noyaBoxIcon, width - pad - 295, height - 73, 52, 52, 0, true) ? 235 : 300;
	label(t.toolbox, width - pad, height - 59, markWidth, 20, ink, 'right');
	label(i18n.ts._aboutCamp.organization, width - pad, height - 31, markWidth, 15, blue, 'right', 500);

	return encodeShareImage(canvas);
}
