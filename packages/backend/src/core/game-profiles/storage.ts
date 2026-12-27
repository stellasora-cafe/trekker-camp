/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomBytes } from 'node:crypto';
import { MiGameProfile } from '@/models/GameProfile.js';
import { MiUser } from '@/models/User.js';
import { MiFollowing } from '@/models/Following.js';
import { MiBlocking } from '@/models/Blocking.js';
import { ApiError } from '@/server/api/error.js';
import { packCard, privateVisibility } from './profiles.js';
import type { Audience } from './profiles.js';
import type { Region } from './schema.js';
import type { DataSource, EntityManager } from 'typeorm';

// Serialize writes per camp owner, including the first bind (when no profile row exists yet).
export function withOwner<T>(db: DataSource, userId: string, work: (manager: EntityManager) => Promise<T>) {
	return db.transaction(async manager => {
		await manager.findOneOrFail(MiUser, { where: { id: userId }, select: { id: true }, lock: { mode: 'pessimistic_write' } });
		return work(manager);
	});
}

export async function bind(manager: EntityManager, userId: string, region: Region, uid: string) {
	const existing = await manager.findOneBy(MiGameProfile, { userId, region, uid });
	if (existing?.active) return existing;
	const primary = !await manager.existsBy(MiGameProfile, { userId, active: true, primary: true });
	const row = existing ?? manager.create(MiGameProfile, {
		id: randomBytes(16).toString('hex'), userId, region, uid, revision: 0,
		profile: {}, fieldTimes: {}, history: [], stats: { total: 0, pools: [] },
		affinity: [], affinityAt: null, updatedAt: null,
	});
	row.active = true;
	row.primary = primary;
	row.visibility = privateVisibility();
	row.revision++;
	return manager.save(row);
}

export function staleBinding(id: string) {
	return { message: 'Binding not found or changed.', code: 'STALE_GAME_PROFILE', id, httpStatusCode: 409 };
}

export async function requireBinding(
	manager: EntityManager, userId: string, ps: { id: string; revision: number }, error: ReturnType<typeof staleBinding>, active = true,
) {
	const row = await manager.findOneBy(MiGameProfile, { userId, id: ps.id, revision: ps.revision, active });
	if (!row) throw new ApiError(error);
	return row;
}

export async function unbind(manager: EntityManager, row: MiGameProfile) {
	const primary = row.primary;
	row.active = false;
	row.primary = false;
	row.visibility = privateVisibility();
	row.revision++;
	await manager.save(row);
	if (primary) {
		const next = await manager.findOne(MiGameProfile, {
			where: { userId: row.userId, active: true }, order: { id: 'ASC' }, select: { id: true },
		});
		if (next) await manager.update(MiGameProfile, { id: next.id, userId: row.userId }, { primary: true });
	}
}

export async function readCards(
	manager: EntityManager, userId: string, viewerId?: string, requested?: Exclude<Audience, 'owner'>, cardId?: string, brief?: boolean,
) {
	if (!await manager.existsBy(MiUser, { id: userId, isDeleted: false, isSuspended: false })) return [];
	let audience: Audience = 'public';
	if (viewerId === userId) {
		audience = requested ?? 'owner';
	} else if (viewerId) {
		if (await manager.existsBy(MiBlocking, [
			{ blockerId: userId, blockeeId: viewerId }, { blockerId: viewerId, blockeeId: userId },
		])) return [];
		if (requested !== 'public' && await manager.existsBy(MiFollowing, { followerId: viewerId, followeeId: userId })) audience = 'followers';
	}
	const rows = await manager.find(MiGameProfile, {
		where: { userId, ...(cardId ? { id: cardId } : {}), ...(audience === 'owner' ? {} : { active: true }) },
		order: { active: 'DESC', primary: 'DESC', id: 'ASC' },
		select: brief ? {
			id: true, uid: true, region: true, active: true, primary: true, revision: true,
			profile: true, visibility: true, stats: true, updatedAt: true,
		} : undefined,
	});
	return rows.map(row => packCard(row, audience, brief)).filter(card => card !== null);
}
