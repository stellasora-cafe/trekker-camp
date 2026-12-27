/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { encodeQRCore } from 'etiket/qr';
import type { entities } from 'misskey-js';
import { host } from '@@/js/config.js';
import { notePoster, renderSharePoster } from '@/utility/share-poster.js';
import { i18n } from '@/i18n.js';

// MFM recognizes host names, but treats the dev server's port as a separate text node.
vi.mock('@@/js/config.js', async importOriginal => ({
	...await importOriginal<typeof import('@@/js/config.js')>(),
	host: 'camp.example', url: 'https://camp.example',
}));

const link = 'https://camp.example/notes/post1';
const photo = { id: 'photo', type: 'image/webp', url: 'https://media.example/full', thumbnailUrl: 'https://media.example/thumb', isSensitive: false } as entities.DriveFile;
const article = { title: 'Article', intro: 'Introduction', coverId: photo.id, body: 'Body', length: 4 };

function note(fields: Partial<entities.Note> = {}): entities.Note {
	return {
		id: 'post1', visibility: 'public', text: 'Hello', files: [photo],
		user: { name: 'Guest', username: 'guest', host: null, avatarUrl: 'https://media.example/avatar' },
		...fields,
	} as entities.Note;
}

describe('public poster projection', () => {
	test('rejects restricted or unavailable posts, even if their body is present', () => {
		const restricted: Partial<entities.Note>[] = [
			{ visibility: 'specified' }, { visibility: 'followers' }, { deletedAt: '2025-01-01' }, { isHidden: true },
			{ channelId: 'unknown' }, { channel: { isSensitive: true } as entities.Note['channel'] },
			{ user: { ...note().user, requireSigninToViewContents: true } },
		];
		for (const fields of restricted) expect(notePoster(note(fields), link)).toBeNull();
	});

	test('formats local mentions, MFM and newlines without importing quote or reply contents', () => {
		const quoted = note({ text: 'Private', visibility: 'specified' });
		const post = note({
			visibility: 'home', renote: quoted, reply: quoted,
			text: '**Greeting** @you@' + host + ' @other@remote.example\n[Go](https://example.com) $[img 1]$[potentials 123]',
		});
		expect(notePoster(post, link)).toEqual({
			kind: 'note', url: link, title: 'Guest', author: '@guest', avatar: post.user.avatarUrl,
			text: 'Greeting @you @other@remote.example\nGo', image: photo.thumbnailUrl,
		});
	});

	test('shortens local author handles while preserving remote hosts', () => {
		const guest = note().user;
		expect(notePoster(note({ user: { ...guest, host: host.toUpperCase() } }), link)?.author).toBe('@guest');
		expect(notePoster(note({ user: { ...guest, host: 'remote.example' } }), link)?.author).toBe('@guest@remote.example');
	});

	test('projects only the warning, including when it is empty', () => {
		for (const cw of ['Spoilers', '']) {
			const model = notePoster(note({ article, cw }), link);
			expect(model?.title).toBe('Guest');
			expect(model?.text).toBe(cw || i18n.ts.sensitive);
			expect(model?.image).toBeUndefined();
			expect(JSON.stringify(model)).not.toMatch(/Hello|Article|Introduction|Body|thumb/);
		}
	});

	test('uses article intro and cover and omits unsafe media', () => {
		const other = { ...photo, id: 'other', thumbnailUrl: 'https://media.example/other' };
		expect(notePoster(note({ article, files: [other, photo] }), link)).toMatchObject({
			kind: 'note', title: article.title, text: article.intro, image: photo.thumbnailUrl,
		});
		for (const file of [
			{ ...photo, isSensitive: true }, { ...photo, type: 'image/svg+xml' },
			{ ...photo, thumbnailUrl: 'data:image/png,abc' }, { ...photo, thumbnailUrl: 'https://name:password@media.example/' },
		]) {
			expect(notePoster(note({ files: [file] }), link)?.image).toBeUndefined();
		}
	});
});

describe('poster layout', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	function mockCanvas() {
		vi.stubGlobal('Image', class {
			async decode() { throw new Error('Unavailable'); }
		});
		const text: string[] = [];
		const rectangles: number[][] = [];
		const ctx = {
			save() {}, restore() {}, beginPath() {}, roundRect() {}, fill() {}, translate() {}, moveTo() {},
			quadraticCurveTo() {}, rotate() {}, resetTransform() {}, scale() {},
			createLinearGradient: () => ({ addColorStop() {} }),
			fillRect: (...args: number[]) => rectangles.push(args),
			fillText: (value: string) => text.push(value),
			measureText: (value: string) => ({ width: value.length * 19 }),
		};
		vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
		vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type) => callback(new Blob([], { type })));

		return { text, rectangles };
	}

	test('keeps closing punctuation with the article excerpt and only adds a small brand signature', async () => {
		const { text, rectangles } = mockCanvas();
		const prefix = '星'.repeat(25);
		const post = note({ article: { ...article, intro: prefix + '塔。下一站。' } });
		await renderSharePoster(notePoster(post, link)!);
		expect(text).toEqual([article.title, '@guest', prefix, '塔。下一站。', i18n.ts._aboutCamp.name]);
		expect(rectangles).toHaveLength(1);
	});

	test('keeps posts free of QR codes and preserves scannable profiles and links when images fail', async () => {
		const { text, rectangles } = mockCanvas();
		for (const kind of ['note', 'profile', 'link'] as const) {
			const profile = kind === 'profile';
			rectangles.length = 0;
			text.length = 0;
			const qrUrl = profile ? 'https://camp.example/users/guest' : undefined;
			const blob = await renderSharePoster({ kind, url: link, qrUrl, title: 'Guest', text: '🌱'.repeat(800), image: photo.url });
			expect(blob.type).toBe('image/jpeg');
			expect(text).toContain(i18n.ts._aboutCamp.name);
			expect(text.some(line => line.endsWith('…'))).toBe(!profile);
			if (kind === 'note') {
				expect(rectangles).toHaveLength(1); // Only the background, no QR modules or quiet zone.
				expect(text[0]).toBe('Guest');
				expect(text.at(-1)).toBe(i18n.ts._aboutCamp.name);
				expect(text.slice(1, -1).every(line => /^(?:🌱)+…?$/u.test(line))).toBe(true);
				continue;
			}
			expect(text).toContain(profile ? i18n.ts._qr.scanProfile : i18n.ts._qr.scanContent);
			const modules = encodeQRCore(qrUrl ?? link, { ecLevel: 'M', boostEcc: true });
			const dark = rectangles.slice(2); // Exclude the background and quiet zone.
			expect(dark).toHaveLength(modules.flat().filter(Boolean).length);
			const [x, y, step] = dark[0];
			expect(step).toBeGreaterThan(profile ? 10 : 3);
			for (const [left, top, w, h] of dark) {
				expect([left, top, w, h].every(Number.isInteger) && w === step && h === step).toBe(true);
				expect(modules[(top - y) / step][(left - x) / step]).toBe(true);
			}
		}
	});
});
