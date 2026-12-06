/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { In } from 'typeorm';
import type { DataSource, EntityManager } from 'typeorm';
import { check, lockUsers, sortedUsers } from './protocol.js';
import { HeartlinkAgentDelegation, HeartlinkConversation, HeartlinkKeyEnvelope, MiUser } from '@/models/_.js';

async function currentSubjects(tx: EntityManager, owner: string) {
	const conversations = await tx.find(HeartlinkConversation, { where: [{ userA: owner }, { userB: owner }], select: { userA: true, userB: true } });
	const peers = conversations.map(c => c.userA === owner ? c.userB : c.userA).filter((id): id is string => id !== null);
	const present = await tx.find(MiUser, { where: { id: In(peers) }, select: { id: true } });
	return sortedUsers([...new Set([owner, ...present.map(u => u.id)])]);
}

export async function withGrantLocks<T>(db: DataSource, owner: string, write: (tx: EntityManager) => Promise<T>) {
	const retry = new Error('Conversation participants changed while acquiring authorization locks');
	for (let attempt = 0; ; attempt++) {
		try {
			return await db.transaction(async tx => {
				const users = await currentSubjects(tx, owner);
				await lockUsers(tx, users);
				const current = await currentSubjects(tx, owner);
				if (current.length !== users.length || current.some((id, i) => id !== users[i])) throw retry;
				return write(tx);
			});
		} catch (error) {
			if (error !== retry) throw error;
			check(attempt < 3, 'conflict');
		}
	}
}

// Callers hold the owner row and the delegation row before taking conversation locks.
export async function freezeDelegation(tx: EntityManager, g: HeartlinkAgentDelegation, permanent: boolean) {
	const ever = await tx.findBy(HeartlinkKeyEnvelope, { recipientKind: 'agent', recipientId: g.delegationId });
	const cutoffs: Record<string, string> = { ...g.cutoffs as Record<string, string> };
	for (const convId of [...new Set(ever.map(e => e.convId))].sort()) {
		const conv = await tx.findOneOrFail(HeartlinkConversation, { where: { convId }, lock: { mode: 'pessimistic_write' } });
		if (!permanent && !ever.some(e => e.convId === convId && e.epoch === conv.currentEpoch)) continue;
		cutoffs[convId] = String(BigInt(conv.nextConvSeq) - 1n);
		if (!conv.pendingRekey) await tx.update(HeartlinkConversation, convId, { pendingRekey: true, accessRev: conv.accessRev + 1 });
	}
	g.cutoffs = cutoffs;
	g.tokenExpiresAt = new Date();
	if (permanent) { g.revokedAt = new Date(); g.autoRenew = false; }
	await tx.save(g);
	return cutoffs;
}
