/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fields } from './schema.js';
import type { Field, History, Profile, SyncRequest, Visibility } from './schema.js';
import type { MiGameProfile } from '@/models/GameProfile.js';

export type Audience = 'owner' | 'followers' | 'public';

export function privateVisibility(): Visibility {
	return Object.fromEntries(fields.map(key => [key, 'private'])) as Visibility;
}

export function summary(row: MiGameProfile) {
	const { id, uid, region, revision, active, profile } = row;
	return { id, uid, region, revision, active, nickname: profile.nickname };
}

export function snapshot(row: MiGameProfile) {
	return {
		...summary(row),
		history: row.history,
		...(Object.keys(row.fieldTimes).length ? {
			profile: row.profile, profileAt: Math.max(...Object.values(row.fieldTimes)),
		} : {}),
		...(row.affinityAt ? { affinity: row.affinity, affinityAt: row.affinityAt.getTime() } : {}),
	};
}

// Compare the contents of a group without changing the order of its actual draws.
// Preserve repeated identical groups from one source at their maximum observed multiplicity.
function groupKey({ category, gid, time, ids }: History[number]) {
	return [category, gid, time, ...[...ids].sort((a, b) => a - b)].join('/');
}

export function mergeHistory(stored: History, incoming: History) {
	const remaining = new Map<string, number>();
	for (const group of stored) {
		const key = groupKey(group);
		remaining.set(key, (remaining.get(key) ?? 0) + 1);
	}
	const merged = [...stored];
	for (const group of incoming) {
		const key = groupKey(group);
		const count = remaining.get(key) ?? 0;
		if (count > 0) remaining.set(key, count - 1);
		else merged.push(group);
	}
	return merged.sort((a, b) => a.time - b.time || a.gid - b.gid);
}

export function validateSnapshot(ps: SyncRequest, now: number) {
	if (Boolean(ps.profile) !== Boolean(ps.profileAt) || Boolean(ps.affinity) !== Boolean(ps.affinityAt)) return false;
	if (Math.max(ps.profileAt ?? 0, ps.affinityAt ?? 0) > now + 5 * 60_000) return false;
	if (ps.history?.some(g => ![1, 2, 3, 4, 6].includes(g.category) || g.gid < 1)) return false;
	if (ps.affinity && (!ps.affinity.length || new Set(ps.affinity.map(a => a.id)).size !== ps.affinity.length)) return false;
	return true;
}

export function mergeSnapshot(row: MiGameProfile, ps: SyncRequest, now: number) {
	let changed = false;
	if (ps.profile && ps.profileAt) {
		for (const key of Object.keys(ps.profile) as (keyof Profile)[]) {
			if (ps.profileAt <= (row.fieldTimes[key] ?? 0)) continue;
			// Explicit empty strings and empty slot arrays clear a value; missing keys never do.
			Object.assign(row.profile, { [key]: ps.profile[key] });
			row.fieldTimes[key] = ps.profileAt;
			changed = true;
		}
	}
	if (ps.affinity && ps.affinityAt && ps.affinityAt > (row.affinityAt?.getTime() ?? 0)) {
		// The game populates the roster progressively. A partial read must not
		// drop known travelers or move the clock past an in-flight complete read.
		const observed = new Set(ps.affinity.map(entry => entry.id));
		if (row.affinity.every(entry => observed.has(entry.id))) {
			row.affinityAt = new Date(ps.affinityAt);
			row.affinity = ps.affinity;
			changed = true;
		}
	}
	if (ps.history?.length) {
		const history = mergeHistory(row.history, ps.history);
		if (history.length !== row.history.length) {
			row.history = history;
			const counts = new Map<number, number>();
			let total = 0;
			for (const { category, ids } of history) {
				total += ids.length;
				counts.set(category, (counts.get(category) ?? 0) + ids.length);
			}
			row.stats = { total, pools: Array.from(counts, ([category, count]) => ({ category, count })) };
			changed = true;
		}
	}
	if (changed) row.updatedAt = new Date(now);
	return changed;
}

const profileFields: Record<keyof Profile, Field> = {
	nickname: 'nickname', level: 'level', avatarId: 'avatarId', frameId: 'avatarId', showSkinId: 'avatarId',
	appellation: 'appellation', titlePrefix: 'appellation', titleSuffix: 'appellation',
	signature: 'signature', titles: 'titles', members: 'members',
};

export function packCard(row: MiGameProfile, audience: Audience, brief = false) {
	const own = audience === 'owner';
	const allowed = (key: Field) => own || row.visibility[key] === 'public' ||
		(audience === 'followers' && row.visibility[key] === 'followers');
	if (!own && (!row.active || !allowed('card'))) return null;

	const profile: Profile = {};
	for (const key of Object.keys(profileFields) as (keyof Profile)[]) {
		if (allowed(profileFields[key]) && row.profile[key] !== undefined) Object.assign(profile, { [key]: row.profile[key] });
	}
	const available = (['history', 'affinity', 'ranking'] as const).filter(allowed);
	return {
		id: row.id, active: row.active, primary: row.primary, available,
		...(own ? { revision: row.revision, visibility: row.visibility } : {}),
		...(allowed('region') ? { region: row.region } : {}),
		...(allowed('uid') ? { uid: row.uid } : {}),
		...(allowed('updatedAt') && row.updatedAt ? { updatedAt: row.updatedAt.getTime() } : {}),
		...(Object.keys(profile).length ? { profile } : {}),
		...(allowed('stats') ? { stats: row.stats } : {}),
		...(!brief && allowed('history') ? { history: row.history } : {}),
		...(!brief && allowed('affinity') ? { affinity: row.affinity } : {}),
		...(!brief && allowed('ranking') ? {
			ranking: row.affinity.map(({ id, name, level }) => ({ id, name, level }))
				.sort((a, b) => b.level - a.level || a.id - b.id),
		} : {}),
	};
}
