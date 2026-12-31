/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { drawPools, drawView } from '@/pages/user/game-profile-draws.js';
import { encodeCard, pageCount, posterPage, posterView } from '@/pages/user/game-profile-draw-poster.js';
import type { Card } from '@/pages/user/game-profile.js';

const card: Card = { id: 'a'.repeat(32), active: true, primary: true, available: ['history'], region: 'cn' };
const group = (ids: number[], time = 1, gid = 10110, category = 1) => ({
	category, gid, time: (gid === 10166 ? 1798052340 : 1768421400) + time, ids,
});
const hidden = 999;

describe('observed recruitment records', () => {
	test('legacy and masked groups give identical counts, intervals, featured resets and averages', () => {
		const history = [
			group([211001, 158, 212001, 119, 112], 2, 10166),
			group([211006, 103, 110, 212002, 110], 1),
		];
		const legacy = drawPools({ ...card, history }, {});
		const redacted = history.map(g => ({ ...g, ids: g.ids.map(id => id > 200000 ? hidden : id) }));
		expect(drawPools({ ...card, history: redacted }, {})).toEqual(legacy);
		const pool = legacy[0];
		expect(pool).toMatchObject({
			total: 10, average: '2.5', pity: 5, unknown: 0,
			results: { featured: 2, secondary: 1, off: 1, unknown: 0 },
		});
		const five = drawView(pool, 5);
		expect(five.rows.map(v => v.interval)).toEqual([2, 2, 2, 3]);
		expect(five.rows.at(-1)?.first).toBe(true);
		expect(five.tiles.map(v => v.count)).toEqual([1, 1, 2]);
		expect(drawView(pool, 4).rows.map(v => v.interval)).toEqual([8, 2]);
		expect(history[0].gid).toBe(10166);
	});

	test('no UP guarantee is inferred from first off-banner, special or unrecognized pools', () => {
		const pools = drawPools({ ...card, history: [
			group([114, hidden]), group([214004, 214029], 2, 20110, 3),
			group([110, 103], 3, 1, 2), group([214004], 4, 2, 4), group([110], 5, 1001, 6),
			group([110], 6, 5), group([110], 7, 10199),
		] }, {});
		expect(pools.map(p => [p.key, p.pity])).toEqual([[1, undefined], [2, 1], [3, 1], [4, 0], [6, undefined], [-10199, undefined], [-5, undefined]]);
		expect(pools[0].hits[5][0].result).toBe('off');
		expect(pools[5].hits[5][0].result).toBe('unknown');
		expect(pools[4].hits[5][0].result).toBeUndefined();
	});

	test('missing region, catalog gaps and time ties cannot fabricate outcomes or intervals', () => {
		const [privateRegion] = drawPools({ ...card, region: undefined, history: [group([110])] }, { banners: { 10110: 'CN' } });
		expect(privateRegion.hits[5][0].result).toBe('unknown');
		expect(privateRegion.hits[5][0].banner).not.toBe('CN');
		expect(privateRegion.pity).toBeUndefined();
		const [partial] = drawPools({ ...card, history: [
			group([110, 800001, 115]), group([110], 2), group([114], 2), group([112, 114], 3),
		] }, {});
		expect(partial.average).toBeUndefined();
		expect(partial.unknown).toBe(1);
		expect(partial.hits[5].map(v => v.interval)).toEqual([undefined, undefined, undefined, undefined, 1]);
		expect(partial.pity).toBeUndefined();
		expect(drawPools({ ...card, history: [] }, {})).toEqual([]);
	});

	test('bounded pages and true bar scale include long histories and very short gaps', () => {
		const history = Array.from({ length: 1200 }, (_, time) => group([110, 110, ...Array(98).fill(hidden)], time + 1));
		const [pool] = drawPools({ ...card, history }, {});
		const view = drawView(pool, 5);
		expect(view.scale).toBe(100);
		expect(view.rows[0].interval).toBe(1);
		expect(pool.total).toBe(120000);
		expect(pool.pity).toBe(98);
		expect(pageCount(view, true, true)).toBe(127);
		expect(pageCount(view, true, false)).toBe(1);
	});
});

test('regional records outside the snapshot, wrong kinds and implausible streaks remain unknown', () => {
	for (const region of ['cn', 'bili', 'intl', 'kr', 'jp', 'tw'] as const) {
		const [pool] = drawPools({ ...card, region, history: [group([110])] }, {});
		expect(pool.pity).toBe(0);
		const [expired] = drawPools({ ...card, region, history: [{ ...group([110]), time: 1 }] }, {});
		expect(expired.hits[5][0].result).toBe('unknown');
	}
	const [wrongType] = drawPools({ ...card, history: [group([110])] }, { items: { 110: { name: 'Mismatch', kind: 'disc', rarity: 5 } } });
	expect(wrongType.pity).toBeUndefined();
	const [gap] = drawPools({ ...card, history: [group([110, ...Array(80).fill(hidden)]), group(Array(80).fill(hidden), 2)] }, {});
	expect(gap.pity).toBeUndefined();
});

test('an unrecognized banner interrupts a known limited chain without double-counting', () => {
	const [limited, unknown] = drawPools({ ...card, history: [group([110]), group([110], 2, 17000), group([115], 3)] }, {});
	expect(limited.total).toBe(2);
	expect(unknown.total).toBe(1);
	expect(limited.hits[5][0].interval).toBeUndefined();
	expect(limited.pity).toBeUndefined();
});

describe('recruitment share card', () => {
	test('matches the 195-pull NoyaBox fixture without joining counters or changing the active pool', () => {
		const draws = (gid: number, category: number, length: number, offset: number, items: Record<number, number>) => {
			const ids = Array.from({ length }, (_, i) => items[i + 1] ?? ((i + 1) % 17 === 0 ? 103 : hidden));
			return Array.from({ length: Math.ceil(length / 10) }, (_, i) => ({
				gid, category, time: 1798052340 + offset + i, ids: ids.slice(i * 10, i * 10 + 10),
			}));
		};
		const pools = drawPools({ ...card, history: [
			...draws(10166, 1, 102, 20, { 16: 125, 40: 166, 47: 110, 81: 158, 93: 166 }),
			...draws(20166, 3, 93, 0, { 16: 214072, 40: 214048, 47: 214003, 81: 214072 }),
		] }, {});
		const selected = drawView(pools[0], 5);
		const report = posterView(selected, pools);
		expect(report.pool).toMatchObject({ total: 195, average: '21.7', results: { featured: 4, secondary: 2, off: 3, unknown: 0 } });
		expect(report.pool.hits[4]).toHaveLength(11);
		expect(report.progress.map(p => p.pity)).toEqual([9, 12]);
		expect(report.tiles.map(t => t.count)).toEqual([2, 1, 1, 1, 2, 1, 1]);
		expect(report.rows.map(r => r.interval)).toEqual([12, 34, 7, 24, 16, 34, 7, 24, 16]);
		expect(report.scale).toBe(34);
		expect(posterPage(report, false, false, 0)).toMatchObject({ height: 270, tiles: [], rows: [] });
		expect(posterPage(report, true, true, 0)).toMatchObject({ height: 1086, albumHeight: 196, listHeight: 598 });
		expect(posterView(selected).pool.total).toBe(102);
		expect(selected.scale).toBe(40);
		expect(selected.rows).toHaveLength(5);
	});

	test('the two selections are independent and four-star detail never crosses into five-star rows', () => {
		const pools = drawPools({ ...card, history: [group([110, 103, 112, 800001, 112])] }, {});
		const report = posterView(drawView(pools[0], 4));
		expect(report.pool.average).toBeUndefined();
		expect(report.progress).toEqual([]);
		expect(posterPage(report, true, false, 0).rows).toEqual([]);
		expect(posterPage(report, false, true, 0).tiles).toEqual([]);
		expect(report.rows.map(r => r.id)).toEqual([112, 112, 103]);
		expect(report.rows[0].interval).toBeUndefined();
	});

	test('unknown order across pools never supplies a latest portrait', () => {
		const pools = drawPools({ ...card, history: [group([110]), group([214004], 1, 20110, 3)] }, {});
		expect(posterView(drawView(pools[0], 5), pools).pool.latest).toBeUndefined();
	});
});

describe('mobile PNG export', () => {
	test('all layouts fit 4096px at 2x without losing rows or tiles', () => {
		const pools = drawPools({ ...card, history: [group([110, 112])] }, {});
		const report = posterView(drawView(pools[0], 5));
		report.rows = Array.from({ length: 61 }, (_, id) => ({ ...report.rows[0], id }));
		report.tiles = Array.from({ length: 73 }, (_, id) => ({ ...report.tiles[0], id }));
		report.progress = Array.from({ length: 4 }, () => ({ name: 'pool', pity: 1 }));
		for (const album of [false, true]) {
			for (const details of [false, true]) {
				const pages = Array.from({ length: pageCount(report, album, details) }, (_, i) => posterPage(report, album, details, i));
				expect(pages.every(p => p.height * 2 <= 4096)).toBe(true);
				expect(pages.flatMap(p => p.rows)).toEqual(details ? report.rows : []);
				expect(pages.flatMap(p => p.tiles)).toEqual(album ? report.tiles : []);
			}
		}
		expect(posterPage(report, true, true, 0).height * 2).toBe(3988);
	});

	test.each(['abort', 'null', 'draw'])('releases the bitmap on %s', async failure => {
		const controller = new AbortController();
		let canvas!: HTMLCanvasElement;
		await expect(encodeCard(controller.signal, target => {
			canvas = target;
			if (failure === 'draw') throw new Error('draw');
			vi.spyOn(canvas, 'toBlob').mockImplementation(callback => {
				if (failure === 'abort') controller.abort();
				callback(failure === 'null' ? null : new Blob());
			});
		})).rejects.toThrow();
		expect([canvas.width, canvas.height]).toEqual([0, 0]);
	});
});
