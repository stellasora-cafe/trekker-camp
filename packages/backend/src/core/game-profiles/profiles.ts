/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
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
		history: row.history.map(visibleGroup),
		...(Object.keys(row.fieldTimes).length ? {
			profile: row.profile, profileAt: Math.max(...Object.values(row.fieldTimes)),
		} : {}),
		...(row.affinityAt ? { affinity: row.affinity, affinityAt: row.affinityAt.getTime() } : {}),
	};
}

// NoyaBox tracker/data/{cn,intl,jp,tw}/catalog.json @ 2fb3210. All four
// catalogs agree (bili uses cn, kr uses intl). 212004 is NOT in the list.
// Keep one positive integer per slot for pre-existing sync/archive readers.
const hiddenThree = 999;

function maskItem(id: number) {
	return (id >= 211001 && id <= 211008) || (id >= 212001 && id <= 212010 && id !== 212004) ? hiddenThree : id;
}

// Always project explicitly: legacy rows stay intact and internal deduplication
// metadata must never leave the server, including when restoring a device.
function visibleGroup({ category, gid, time, ids }: History[number]) {
	return { category, gid, time, ids: ids.map(maskItem) };
}

type StoredGroup = History[number] & { digest?: string };

function groupKey({ category, gid, time, ids }: History[number]) {
	return [category, gid, time, ...[...ids].sort((a, b) => a - b)].join('/');
}

// Old clients may send distinct groups in separate requests at the same
// second, differing only in their three-stars. Keep one group fingerprint
// for that case, never individual IDs or fingerprints for those slots.
function fingerprint(group: StoredGroup) {
	if (group.ids.includes(hiddenThree)) return group.digest;
	if (!group.ids.some(id => maskItem(id) !== id)) return;
	return createHash('sha256').update(groupKey(group)).digest('base64url');
}

export function mergeHistory(stored: History, incoming: History) {
	const remaining = new Map<string, { total: number; anonymous: number; matches: Map<string, number> }>();
	for (const group of stored) {
		const key = groupKey(visibleGroup(group));
		const bucket = remaining.get(key) ?? { total: 0, anonymous: 0, matches: new Map<string, number>() };
		const digest = fingerprint(group);
		if (digest) bucket.matches.set(digest, (bucket.matches.get(digest) ?? 0) + 1);
		else bucket.anonymous++;
		bucket.total++;
		remaining.set(key, bucket);
	}

	// Match exact groups first, then anonymous restores by maximum observed
	// multiplicity. Append in original order, not matching order.
	const additions = incoming.map((group): StoredGroup => {
		const visible = visibleGroup(group);
		const digest = fingerprint(group);
		return digest ? { ...visible, digest } : visible;
	});
	const merged = [...stored];
	const matched = new Set<StoredGroup>();
	for (const group of additions) {
		const bucket = remaining.get(groupKey(group));
		if (!bucket || !group.digest) continue;
		const count = bucket.matches.get(group.digest) ?? 0;
		if (count > 0) bucket.matches.set(group.digest, count - 1);
		else if (bucket.anonymous > 0) bucket.anonymous--;
		else continue;
		bucket.total--;
		matched.add(group);
	}
	for (const group of additions) {
		if (matched.has(group)) continue;
		const bucket = remaining.get(groupKey(group));
		if (!group.digest && bucket && bucket.total > 0) bucket.total--;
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
		...(!brief && allowed('history') ? { history: row.history.map(visibleGroup) } : {}),
		...(!brief && allowed('affinity') ? { affinity: row.affinity } : {}),
		...(!brief && allowed('ranking') ? {
			ranking: row.affinity.map(({ id, name, level }) => ({ id, name, level }))
				.sort((a, b) => b.level - a.level || a.id - b.id),
		} : {}),
	};
}
