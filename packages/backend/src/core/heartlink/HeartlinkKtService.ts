/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { buildInclusionProof, compareBytes, computeDmConvId, concat, encodeCbor, fromBase64Url, hashStructure, hybridVerify, sameCbor, sha256, smtKey, T, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import { readBody } from '@trekker-camp/heartlink-vault';
import { Between, DataSource } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { HeartlinkIdentity, HeartlinkKtHead, HeartlinkKtLog } from '@/models/_.js';
import { accountPath, directoryGrants, logId } from './directory-log.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { ApiError } from '@/server/api/error.js';
import { binary, check, errors, integer, pack, pair, tuple, unpack } from './protocol.js';

const split = (size: number) => 2 ** (Math.ceil(Math.log2(size)) - 1);
const inner = (a: Uint8Array, b: Uint8Array) => sha256(concat(Uint8Array.of(1), a, b));
class HeadAdvanced extends Error {}

// The frontier immediately before the last leaf contains every completed left
// subtree along its path. Fold just the levels inside the requested interval.
async function subtree(tx: EntityManager, start: number, size: number): Promise<Uint8Array> {
	const end = start + size - 1;
	const leaf = await tx.findOneByOrFail(HeartlinkKtLog, { leafIndex: String(end) });
	let root = fromBase64Url(leaf.leafHash);
	if (size === 1) return root;
	const head = await tx.findOneByOrFail(HeartlinkKtHead, { logId, treeSize: String(end) });
	const frontier = unpack(head.frontier);
	check(Array.isArray(frontier));
	for (let span = 1, level = 0; span < size; span *= 2, level++) {
		if (Math.floor((size - 1) / span) % 2) root = inner(binary(frontier[level], 32), root);
	}
	return root;
}

async function consistencyPath(tx: EntityManager, start: number, size: number, n: number, known = true): Promise<Uint8Array[]> {
	if (!n || size === n) return known ? [] : [await subtree(tx, start, size)];
	const k = split(size);
	if (n <= k) return [...await consistencyPath(tx, start, k, n, known), await subtree(tx, start + k, size - k)];
	return [...await consistencyPath(tx, start + k, size - k, n - k, false), await subtree(tx, start, k)];
}

async function inclusionPath(tx: EntityManager, start: number, size: number, index: number): Promise<Uint8Array[]> {
	if (size === 1) return [];
	const k = split(size);
	if (index < k) return [...await inclusionPath(tx, start, k, index), await subtree(tx, start + k, size - k)];
	return [...await inclusionPath(tx, start + k, size - k, index - k), await subtree(tx, start, k)];
}

@Injectable()
export class HeartlinkKtService {
	private readonly pending = new Map<string, ReturnType<HeartlinkKtService['witness']>>();

	constructor(@Inject(DI.db) private db: DataSource, private keys: HeartlinkKeyService) {}

	public async proof(tx: EntityManager, identity: HeartlinkIdentity, viewer: string, convId?: string, oldSize = 0) {
		const { origin } = this.keys;
		const head = await tx.findOneOrFail(HeartlinkKtHead, { where: { logId }, order: { treeSize: 'DESC' } });
		const size = Number(head.treeSize);
		check(Number.isSafeInteger(size) && oldSize >= 0 && oldSize <= size);
		const latest = await tx.findOneByOrFail(HeartlinkKtLog, { leafIndex: identity.ktRef });
		const event = unpack(latest.event);
		check(Array.isArray(event));
		const accountKey = smtKey(origin, 'kt-account', fromBase64Url(identity.opaqueAccountId));
		const path = await accountPath(tx, origin, accountKey);
		const grants = await directoryGrants(tx, origin, identity);
		const committed = tuple(event[1], 9);
		check(sameCbor(committed[8], grants.tree.root) && sameCbor(committed[7], T(origin, 'grant-access', grants.all)), 'witness');
		let convProof: string | null = null;
		if (convId) {
			check(viewer !== identity.userId && convId === toBase64Url(computeDmConvId(origin, viewer, identity.userId)), 'denied');
			convProof = pack(grants.tree.proof(smtKey(origin, 'kt-conv', fromBase64Url(convId))));
		}
		const specific = grants.specific.get(convId ?? '') ?? [];
		const applicable = new Set([...grants.all, ...specific].map(row => row[1]));
		const certificates = grants.grants.filter(g => applicable.has(g.delegationId)).map(g => {
			let peerProof: string | null = null;
			if (g.scopeKind === 'allowlist_peers') {
				const rows = (g.scopeValues as [string, string][]).map(([peer, salt]) => [peer, fromBase64Url(salt)])
					.sort((a, b) => compareBytes(encodeCbor(a), encodeCbor(b)));
				const index = rows.findIndex(row => row[0] === viewer);
				check(index >= 0, 'scope');
				peerProof = pack(['allow-peer', rows.length, index, rows[index], buildInclusionProof(origin, 'allow-peer', rows, index)]);
			}
			return { delegationId: g.delegationId, cert: g.cert, peerProof };
		});
		const index = Number(latest.leafIndex);
		return { signedHead: head.signedHead, event: latest.event, treeSize: size, leafIndex: index,
			accountProof: pack(['kt-account', accountKey, event[1], path]), convProof,
			allDmsGrants: grants.all.map(row => pack(row)), specificGrants: specific.map(row => pack(row)), certificates,
			inclusionProof: pack(['kt-log', size, index, event[0], await inclusionPath(tx, 0, size, index)]),
			consistencyProof: pack(['kt-log', oldSize, size, await consistencyPath(tx, 0, size, oldSize)]) };
	}

	// Only share the witness exchange. Each caller needs its own proof and viewer-specific grants.
	public async witnessed<T extends { signedHead: string }>(read: () => Promise<T>) {
		for (let attempt = 0; ; attempt++) {
			const result = await read();
			const { signedHead } = result;
			let pending = this.pending.get(signedHead);
			if (!pending) {
				pending = this.witness(signedHead).finally(() => this.pending.delete(signedHead));
				this.pending.set(signedHead, pending);
			}
			try {
				return { result, evidence: await pending };
			} catch (error) {
				if (error instanceof HeadAdvanced && attempt === 0) continue;
				throw new ApiError(errors.witness);
			}
		}
	}

	private async witness(signedHead: string) {
		const nodes = ['cf', 'vercel'] as const;
		if (!process.env.HEARTLINK_WITNESS_SET_ID && nodes.every(n => !process.env['HEARTLINK_WITNESS_' + n.toUpperCase() + '_KEY'])) {
			check(process.env.NODE_ENV !== 'production' && (process.env.HEARTLINK_WITNESS_MODE === 'tofu' || process.env.NODE_ENV === 'test' && process.env.HEARTLINK_WITNESS_MODE !== 'public'), 'witness');
			return { trustMode: 'tofu' as const, witnesses: [] as string[] };
		}
		const [target] = tuple(unpack(signedHead), 2);
		const size = integer(tuple(target, 5)[1]);
		const witnesses = await Promise.all(nodes.map(async node => {
			const base = process.env['HEARTLINK_VAULT_' + node.toUpperCase() + '_URL'];
			const key = process.env['HEARTLINK_WITNESS_' + node.toUpperCase() + '_KEY'];
			check(base && key && process.env.HEARTLINK_WITNESS_SET_ID, 'witness');
			const url = new URL('/heartlink-vault/v1/nodes/' + node + '/witness/', base);
			const readFreshness = async () => {
				const get = await fetch(new URL('freshness', url), { signal: AbortSignal.timeout(5000), redirect: 'error' });
				// An empty witness has no signed head until its first submission.
				if (get.status === 400) return { result: null, oldSize: 0 };
				check(get.ok, 'witness');
				const result = await readBody(get);
				const [previous] = tuple(result, 2);
				const [body] = tuple(previous, 2);
				const oldSize = integer(tuple(body, 5)[1]);
				const stored = await this.db.manager.findOneBy(HeartlinkKtHead, { logId, treeSize: String(oldSize) });
				check(stored && sameCbor(tuple(unpack(stored.signedHead), 2)[0], body), 'witness');
				if (oldSize > size) throw new HeadAdvanced();
				return { result, oldSize };
			};
			let { result, oldSize } = await readFreshness();
			const catchupDeadline = Date.now() + 15000;
			const limit = oldSize + 64;
			while (oldSize < size) {
				// Replay a bounded prefix even after a long outage. The next request can resume it.
				check(oldSize < limit, 'witness');
				const next = Math.min(size, oldSize + 4);
				const [head, leaves, proof] = await Promise.all([
					this.db.manager.findOneByOrFail(HeartlinkKtHead, { logId, treeSize: String(next) }),
					this.db.manager.find(HeartlinkKtLog, { select: { event: true }, where: { leafIndex: Between(String(oldSize), String(next - 1)) }, order: { leafIndex: 'ASC' } }),
					consistencyPath(this.db.manager, 0, next, oldSize),
				]);
				check(leaves.length === next - oldSize, 'witness');
				const remainingMs = catchupDeadline - Date.now();
				check(remainingMs > 0, 'witness');
				const sent = await fetch(new URL('submit-sth', url), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(5000, remainingMs)),
					headers: { 'Content-Type': 'application/cbor' }, body: Buffer.from(encodeCbor([unpack(head.signedHead), proof, leaves.map(leaf => unpack(leaf.event))])) });
				if (sent.status === 400 || sent.status === 409) {
					// Another process may already have committed these events. Never skip a failed append.
					const current = await readFreshness();
					check(current.oldSize > oldSize, 'witness');
					({ result, oldSize } = current);
					continue;
				}
				check(sent.ok, 'witness');
				result = await readBody(sent);
				oldSize = next;
			}
			const [sth, fresh] = tuple(result, 2);
			const [body, sig] = tuple(fresh, 2);
			const [set, witness, seq, issued, hash] = tuple(body, 5);
			check(sameCbor(tuple(sth, 2)[0], target) && sameCbor(hash, hashStructure(target)) && set === process.env.HEARTLINK_WITNESS_SET_ID &&
				witness === node && integer(seq) > 0 && integer(issued) >= Date.now() - 360000 && integer(issued) <= Date.now() + 60000 &&
				hybridVerify(this.keys.origin, 'kt-fresh', body, pair(sig), pair(unpack(key))), 'witness');
			return pack(fresh);
		}));
		await this.db.transaction(async tx => {
			await tx.query('SELECT pg_advisory_xact_lock(1849285, 2)');
			const latest = await tx.getRepository(HeartlinkKtHead).createQueryBuilder('h').where('h.logId = :logId AND h.witnesses IS NOT NULL', { logId })
				.orderBy('h.treeSize', 'DESC').getOne();
			if (latest && Number(latest.treeSize) > size) throw new HeadAdvanced();
			if (latest?.witnesses) for (const [i, value] of witnesses.entries()) {
				const prior = tuple(tuple(unpack(latest.witnesses[i]), 2)[0], 5);
				const next = tuple(tuple(unpack(value), 2)[0], 5);
				check(next[0] === prior[0] && integer(next[3]) >= integer(prior[3]) && (integer(next[2]) > integer(prior[2]) || sameCbor(prior, next)), 'witness');
			}
			if (!latest?.witnesses || witnesses.some((w, i) => latest.witnesses?.[i] !== w)) {
				await tx.update(HeartlinkKtHead, { logId, treeSize: String(size) }, { witnesses });
			}
		});
		return { trustMode: 'witnessed' as const, witnesses };
	}

	public async get(userId: string, viewer: string, convId?: string, oldSize?: number) {
		const { result, evidence } = await this.witnessed(() => this.db.transaction('REPEATABLE READ', async tx => {
			const subject = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
			check(subject, 'upgrade');
			return this.proof(tx, subject, viewer, convId, oldSize);
		}));
		return { ...result, ...evidence };
	}
}
