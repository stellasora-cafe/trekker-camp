/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { asset } from './game-profile.js';
import type { Artwork, Card } from './game-profile.js';
import { i18n } from '@/i18n.js';

type Group = NonNullable<Card['history']>[number];
export type Stars = 4 | 5;
type Result = 'featured' | 'secondary' | 'off' | 'unknown';
export type Hit = {
	id: number; name: string; image?: string; stars: Stars;
	position: number; time: number; banner: string; result?: Result;
	interval?: number; first: boolean; ambiguous: boolean;
};
export type Tile = Pick<Hit, 'id' | 'name' | 'image' | 'stars'> & { count: number };

// Verified numerical facts only, NoyaBox 2fb3210 tracker/data/{cn,intl,jp,tw}
// (bili → cn, kr → intl). All four catalogs agree on these IDs, including
// reruns. Never infer a featured target from arithmetic on an unfamiliar GID.
const four = new Set([103, 107, 108, 111, 112, 113, 116, 117, 118, 120, 123, 126, 127, 142, 147, 150]);
const five = new Set([110, 114, 115, 119, 121, 125, 130, 132, 133, 134, 135, 137, 139, 140, 141, 143, 144, 145, 149, 155, 156, 157, 158, 159, 160, 161, 162, 166]);
type Banner = { start: number; end: number; primary: number; secondary?: number; category: 1 | 3 };
const targets = new Map<number, Banner>();

// Calendar snapshots do not specify maintenance or closing times. Exclude
// changeover dates rather than assign a result at an uncertain boundary.
function pair(start: string, end: string, traveler: number, disc: number, travelerId: number, discId: number, secondTraveler?: number, secondDisc?: number) {
	const dates = { start: Date.parse(start) / 1000 + 86400, end: Date.parse(end) / 1000 };
	targets.set(traveler, { ...dates, primary: travelerId, secondary: secondTraveler, category: 1 });
	targets.set(disc, { ...dates, primary: discId, secondary: secondDisc, category: 3 });
}

pair('2025-10-20', '2025-11-11', 10144, 20144, 144, 214026);
pair('2025-10-28', '2025-11-18', 10155, 20155, 155, 214038);
pair('2025-11-11', '2025-12-02', 10119, 20119, 119, 214028);
pair('2025-11-18', '2025-12-09', 10134, 20134, 134, 214017);
pair('2025-12-02', '2025-12-23', 10149, 20149, 149, 214036);
pair('2025-12-09', '2025-12-30', 10133, 20133, 133, 214015);
pair('2025-12-23', '2026-01-13', 10158, 20158, 158, 214048);
pair('2025-12-30', '2026-01-20', 10125, 20125, 125, 214005);
pair('2026-01-13', '2026-02-03', 10110, 20110, 110, 214004);
pair('2026-01-27', '2026-02-17', 10135, 20135, 135, 214006);
pair('2026-02-03', '2026-02-24', 10159, 20159, 159, 214044);
pair('2026-02-17', '2026-03-10', 10141, 20141, 141, 214027);
pair('2026-02-24', '2026-03-17', 10143, 20143, 143, 214016);
pair('2026-03-10', '2026-03-31', 10132, 20132, 132, 214007);
pair('2026-03-17', '2026-04-07', 10130, 20130, 130, 214008);
pair('2026-03-31', '2026-04-21', 10156, 20156, 156, 214037);
pair('2026-04-16', '2026-05-08', 10145, 20145, 145, 214045);
pair('2026-04-30', '2026-05-19', 11144, 21144, 144, 214026);
pair('2026-05-14', '2026-06-02', 10115, 20115, 115, 214051);
pair('2026-05-26', '2026-06-16', 11155, 21155, 155, 214038);
pair('2026-06-02', '2026-06-23', 10140, 20140, 140, 214054);
pair('2026-06-16', '2026-07-07', 11119, 21119, 119, 214028);
pair('2026-06-30', '2026-07-21', 10114, 20114, 114, 214029);
pair('2026-07-14', '2026-08-04', 11141, 21141, 141, 214027);
pair('2026-07-21', '2026-08-11', 10160, 20160, 160, 214055);
pair('2026-08-04', '2026-08-25', 11133, 21133, 133, 214015);
pair('2026-08-18', '2026-09-08', 10157, 20157, 157, 214057);
pair('2026-09-01', '2026-09-22', 11134, 21134, 134, 214017);
pair('2026-09-08', '2026-09-29', 10137, 20137, 137, 214059);
pair('2026-09-29', '2026-10-20', 10139, 20139, 139, 214061);
pair('2026-10-06', '2026-10-27', 11110, 21110, 110, 214004);
pair('2026-10-20', '2026-11-10', 10162, 20162, 162, 214066);
pair('2026-10-27', '2026-11-17', 11115, 21115, 115, 214051);
pair('2026-11-13', '2026-12-04', 10161, 20161, 161, 214068);
pair('2026-11-17', '2026-12-01', 11143, 21143, 143, 214016);
pair('2026-12-04', '2026-12-22', 10121, 20121, 121, 214070);
pair('2026-12-04', '2026-12-18', 11114, 21114, 114, 214029);
pair('2026-12-22', '2027-01-12', 10166, 20166, 166, 214072, 158, 214048);
pair('2026-12-22', '2027-01-05', 11130, 21130, 130, 214008);
pair('2027-01-05', '2027-01-19', 11140, 21140, 140, 214054);

function rarity(id: number, art: Artwork) {
	if (id === 999 || (id >= 211001 && id <= 211008) || (id >= 212001 && id <= 212010 && id !== 212004)) return 3;
	const rating = art.items?.[id]?.rarity;
	if (rating === 3 || rating === 4 || rating === 5) return rating;
	if (five.has(id) || (id >= 214001 && id <= 214073)) return 5;
	if (four.has(id) || (id >= 213001 && id <= 213026)) return 4;
	return undefined;
}

export function categoryName(category: number) {
	const t = i18n.ts._gameProfile.draws;
	return [undefined, t.limitedTravelers, t.travelers, t.limitedDiscs, t.discs, undefined, t.special][category]
		?? i18n.tsx._gameProfile.pool({ id: category });
}

function bannerName(gid: number, art: Artwork) {
	return art.banners?.[gid] || i18n.tsx._gameProfile.poolFallback({ id: gid });
}

// Keep event and unrecognized banners isolated. Never move them into a
// shared counter based on what the player happened to pull.
function poolKey({ category, gid }: Group) {
	if (gid === 1) return 2;
	if (gid === 2) return 4;
	if (gid === 1001) return 6;
	const target = targets.get(gid);
	if (target && category !== 6) return target.category;
	return -gid;
}

function resultFor(group: Group, id: number, key: number, region: Card['region'], kind?: string): Result | undefined {
	if (key === 2 || key === 4 || key === 6 || group.gid === 5) return;
	const up = targets.get(group.gid);
	if (!region || !up || up.category !== key || group.category !== key) return 'unknown';
	const local = group.time + (region === 'jp' || region === 'kr' ? 9 : 8) * 3600;
	if (local < up.start || local >= up.end) return 'unknown';
	const expected = key === 1 ? 'traveler' : 'disc';
	if (kind && kind !== expected) return 'unknown';
	if (key === 1 ? !five.has(id) : id < 214001 || id > 214073) return 'unknown';
	return id === up.primary ? 'featured' : id === up.secondary ? 'secondary' : 'off';
}

function analyze(groups: Group[], key: number, region: Card['region'], art: Artwork) {
	const limited = key === 1 || key === 3;
	const name = key === -5 ? i18n.ts._gameProfile.draws.journey : key < 0 ? bannerName(-key, art) : categoryName(key);
	const hits: Record<Stars, Hit[]> = { 4: [], 5: [] };
	const last: Record<Stars, number | undefined> = { 4: 0, 5: 0 };
	const results = { featured: 0, secondary: 0, off: 0, unknown: 0 };
	let reset: number | undefined;
	let total = 0;
	let unknown = 0;
	groups.sort((a, b) => a.time - b.time);
	for (const [i, group] of groups.entries()) {
		if (poolKey(group) !== key) {
			last[4] = last[5] = reset = undefined;
			continue;
		}
		const { time, gid } = group;
		const ambiguous = groups[i - 1]?.time === time || groups[i + 1]?.time === time;
		for (const id of group.ids) {
			total++;
			const stars = rarity(id, art);
			if (stars === 3) continue;
			if (!stars) {
				unknown++;
				last[4] = last[5] = reset = undefined;
				continue;
			}
			const item = art.items?.[id];
			const result = stars === 5 ? resultFor(group, id, key, region, item?.kind) : undefined;
			if (result) results[result]++;
			const previous = last[stars];
			hits[stars].push({
				id, stars, time, position: total, banner: bannerName(gid, art), result,
				name: item?.name || '#' + id,
				image: asset(item?.icon) ?? asset(art.cards?.[id]) ?? (item?.kind === 'traveler'
					? asset(art.avatars?.[id]) ?? asset(art.avatars?.[id * 100 + 1]) ?? asset(art.cards?.[id * 100 + 1]) : undefined),
				interval: !ambiguous && previous != null ? total - previous : undefined,
				first: previous === 0 && !ambiguous, ambiguous,
			});
			last[stars] = ambiguous ? undefined : total;
			// Limited banners carry attempts until PRIMARY UP, not any five-star.
			// One-time claims, secondary UP and special pools do not reset it.
			if (stars === 5) {
				if (ambiguous || result === 'unknown') reset = undefined;
				else if (result === 'featured' || key === 2 || key === 4) reset = total;
			}
		}
	}
	hits[5].reverse();
	hits[4].reverse();
	// A gap longer than the corresponding catalog ceiling cannot establish
	// current progress, even if another five-star is visible.
	const latest = hits[5][0];
	const limit = key === 1 || key === 2 ? 160 : 120;
	return {
		key, name, limited, total, unknown, hits, results,
		latest: !latest?.ambiguous && last[5] ? latest : undefined,
		pity: reset == null || total - reset >= limit ? undefined : total - reset,
		average: !unknown && hits[5].length ? (total / hits[5].length).toFixed(1) : undefined,
	};
}

export type DrawPool = ReturnType<typeof analyze>;

export function drawPools(card: Card, artwork: Artwork) {
	const byPool = new Map<number, Group[]>();
	for (const group of card.history ?? []) {
		const key = poolKey(group);
		if (!byPool.has(key)) byPool.set(key, []);
		byPool.get(key)!.push(group);
	}
	// An unfamiliar GID of the same category may interrupt a shared run.
	// Mark the gap in time order without counting those pulls a second time.
	for (const group of card.history ?? []) {
		const key = poolKey(group);
		if (key < 0 && group.gid !== 5 && (group.category === 1 || group.category === 3)) {
			byPool.get(group.category)?.push(group);
		}
	}
	// Profile artwork defaults to CN for older cards. Never use that default
	// to identify a hidden region's banner, items or featured target.
	const art = card.region ? artwork : {};
	return Array.from(byPool, ([key, groups]) => analyze(groups, key, card.region, art))
		.sort((a, b) => Number(b.key > 0) - Number(a.key > 0) || a.key - b.key);
}

export function drawView(pool: DrawPool, stars: Stars) {
	const rows = pool.hits[stars];
	const tiles = new Map<number, Tile>();
	let maximum = stars === 5 ? pool.pity ?? 0 : 0;
	for (const { id, name, image, interval } of rows) {
		maximum = Math.max(maximum, interval ?? 0);
		const tile = tiles.get(id);
		if (tile) tile.count++;
		else tiles.set(id, { id, name, image, stars, count: 1 });
	}
	return { pool, stars, tiles: Array.from(tiles.values()), rows, scale: Math.max(10, Math.ceil(maximum / 10) * 10) };
}

export type DrawView = ReturnType<typeof drawView>;

export function monogram(name: string) {
	return name.startsWith('#') ? name.slice(-2) : Array.from(name)[0];
}
