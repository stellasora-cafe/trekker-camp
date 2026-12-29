/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import { mergeHistory, mergeSnapshot, packCard, privateVisibility, snapshot } from '@/core/game-profiles/profiles.js';
import type { MiGameProfile } from '@/models/GameProfile.js';

const group = (ids: number[], time = 1800000000) => ({ category: 1, gid: 10110, time, ids });
const hidden = 999;

test('old rows survive, new writes strip known three-stars and both response paths project only slots', () => {
	const legacy = group([211001, 110, 103]);
	const row = {
		active: true, fieldTimes: {}, history: [legacy], visibility: privateVisibility(),
		profile: {}, affinity: [],
	} as unknown as MiGameProfile;
	const update = { id: 'test', revision: 1, history: [
		group([103, 211001, 110]), group([212010, 103, 110]), group([212004, 214001], legacy.time + 1),
	] };
	expect(mergeSnapshot(row, update, 1)).toBe(true);
	expect(row.history[0]).toEqual(group([211001, 110, 103]));
	expect(row.history[1].ids).toEqual([hidden, 103, 110]);
	expect(row.stats).toEqual({ total: 8, pools: [{ category: 1, count: 8 }] });
	expect(mergeSnapshot(row, update, 2)).toBe(false);
	const exported = snapshot(row).history;
	expect(exported).toEqual([group([hidden, 110, 103]), group([hidden, 103, 110]), group([212004, 214001], legacy.time + 1)]);
	expect(mergeSnapshot(row, { ...update, history: exported }, 3)).toBe(false);
	expect(packCard(row, 'public')).toBeNull();
	row.visibility.card = 'public';
	row.visibility.history = 'followers';
	expect(packCard(row, 'public')?.history).toBeUndefined();
	expect(packCard(row, 'followers', true)?.history).toBeUndefined();
	expect(packCard(row, 'followers')?.history).toEqual(exported);
	expect(packCard(row, 'owner')?.history).toEqual(exported);
});

test('same-second exact groups and anonymous restores retain maximum multiplicity', () => {
	const a = group([211008, 110]);
	const b = group([212003, 110]);
	const redacted = group([hidden, 110]);
	const stored = mergeHistory([], [a, a]);
	expect(mergeHistory(stored, [b])).toHaveLength(3);
	expect(mergeHistory(stored, [redacted, a])).toHaveLength(2);
	expect(mergeHistory(stored, [a, a, a])).toHaveLength(3);
	expect(mergeHistory([redacted, a], [a, b])).toHaveLength(2);
	expect(mergeHistory(stored, [{ ...a, category: 3 }, { ...a, gid: 10114 }])).toHaveLength(4);
});
