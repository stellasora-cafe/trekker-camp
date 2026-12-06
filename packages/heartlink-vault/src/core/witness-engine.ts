/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	concat, domainEncode, hashStructure, hybridSign, hybridVerify, requireValid, sameCbor, sha256, sha384,
	SparseMerkleTree, smtKey, toBase64Url, verifyConsistencyProof, verifyDeviceInsertion, verifySmtProof,
} from '@trekker-camp/heartlink-crypto';
import type { Cbor, HybridPair, NodeId, SmtProof } from '@trekker-camp/heartlink-crypto';
import { binary, integer, name, pair, readBody, reply, route, tuple } from './protocol.js';
import type { Transaction, VaultNodeStore } from './store.js';

export type Sth = readonly [string, number, Uint8Array, Uint8Array, string];
export type SignedSth = readonly [Sth, HybridPair];
export interface WitnessConfig {
	origin: string;
	nodeId: Exclude<NodeId, 'vps'>;
	logId: string;
	keyId: string;
	directoryKey: HybridPair;
	setId: string;
	witnessSecret: HybridPair;
	resetAuthority?: HybridPair;
	now?: () => number;
}
export function verifySth(cfg: Pick<WitnessConfig, 'origin' | 'logId' | 'keyId' | 'directoryKey'>, signed: Cbor): SignedSth {
	const [body, signature] = tuple(signed, 2);
	const [log, size, root, map, key] = tuple(body, 5);
	requireValid(log === cfg.logId && key === cfg.keyId && hybridVerify(cfg.origin, 'kt-sth', body, pair(signature), cfg.directoryKey));
	return [[log, integer(size), binary(root, 32), binary(map, 32), key], pair(signature)];
}
const inner = (left: Uint8Array, right: Uint8Array) => sha256(concat(Uint8Array.of(1), left, right));

// Each appended row opens the old opaque account leaf against the witness's own
// map root. Reusing that path with the authenticated new value computes the next root.
async function replayEvent(cfg: WitnessConfig, tx: Transaction, input: Cbor, mapRoot: Uint8Array, frontier: (Uint8Array | null)[]) {
	requireValid(Array.isArray(input));
	const [row, value, newPublic, actorSignature, path, addition] = tuple(input, input.length === 6 ? 6 : 5);
	const [kind, opaque, identity, revision, previous, digest, authorization] = tuple(row, 7);
	const account = binary(opaque, 32);
	const accountKey = toBase64Url(account);
	const stored = await tx.get('account', accountKey);
	const old = stored ? tuple(stored, 3) : null;
	const publicKey = pair(newPublic);
	const fields = tuple(value, 9);
	for (const i of [0, 1, 3, 5]) integer(fields[i]);
	for (const i of [2, 4]) binary(fields[i], 48);
	for (const i of [6, 7, 8]) binary(fields[i], 32);
	requireValid(fields[0] === revision && fields[1] === identity && sameCbor(fields[2], hashStructure(publicKey)));
	requireValid(sameCbor(digest, sha384(domainEncode(cfg.origin, 'directory-value', [value]))));
	requireValid(sameCbor(previous, old?.[0] ?? new Uint8Array(48)) && sameCbor(authorization, hashStructure(actorSignature)));
	const oldValue = old ? tuple(old[1], 9) : null;
	requireValid(revision === (oldValue ? integer(oldValue[0]) + 1 : 1));
	let signer = publicKey;
	if (old && oldValue) {
		signer = pair(old[2]);
		if (identity === oldValue[1]) {
			requireValid(['update', 'add-full-device', 'revoke-device', 'delegation', 'inbox'].includes(String(kind)) && sameCbor(signer, publicKey));
			requireValid(integer(fields[3]) >= integer(oldValue[3]) && integer(fields[5]) >= integer(oldValue[5]));
			if (fields[5] === oldValue[5]) {
				requireValid(kind === 'add-full-device' && [3, 4, 7, 8].every(i => sameCbor(fields[i], oldValue[i])));
				const [cert, oldHashes, index, left, right] = tuple(addition, 5);
				const [device, signature] = tuple(cert, 2);
				const [owner, gen, deviceId, role, signingKey, kemKey, start, end, serial] = tuple(device, 9);
				name(owner);
				const [ed, pq] = pair(signingKey);
				binary(ed, 32);
				binary(pq, 1952);
				binary(kemKey, 1216);
				requireValid(gen === identity && role === 'full' && integer(end) > integer(start) && integer(serial) > 0);
				requireValid(hybridVerify(cfg.origin, 'device', device, pair(signature), signer) && Array.isArray(oldHashes));
				requireValid(verifyDeviceInsertion(cfg.origin, binary(oldValue[6]), binary(fields[6]), [name(deviceId), hashStructure(cert), 'active'],
					oldHashes, integer(index), left, right));
			}
		} else {
			requireValid((kind === 'rotate' || kind === 'reset') && identity === integer(oldValue[1]) + 1);
			if (kind === 'reset') {
				requireValid(cfg.resetAuthority);
				signer = cfg.resetAuthority;
			}
		}
	} else requireValid(kind === 'register' && identity === 1);
	requireValid(hybridVerify(cfg.origin, 'kt-event', [cfg.logId, ...tuple(row, 7).slice(0, 6)], pair(actorSignature), signer));
	const key = smtKey(cfg.origin, 'kt-account', account);
	requireValid(Array.isArray(path) && path.length === 256);
	const proof: SmtProof = ['kt-account', key, old?.[1] ?? null, path as Uint8Array[]];
	requireValid(verifySmtProof(cfg.origin, 'kt-account', key, proof[2], proof, mapRoot));
	let updated = sha256(concat(Uint8Array.of(0), domainEncode(cfg.origin, 'smt-leaf', ['kt-account', key, value])));
	for (let i = 0; i < 256; i++) {
		const bit = (key[31 - Math.floor(i / 8)] >> (i % 8)) & 1;
		updated = bit ? inner(path[i], updated) : inner(updated, path[i]);
	}
	tx.put('account', accountKey, [hashStructure(row), value, publicKey]);
	let carry = sha256(concat(Uint8Array.of(0), domainEncode(cfg.origin, 'kt-log', row)));
	let level = 0;
	while (frontier[level]) {
		carry = inner(frontier[level]!, carry);
		frontier[level++] = null;
	}
	frontier[level] = carry;
	return updated;
}

export class KtWitnessEngine {
	constructor(private readonly cfg: WitnessConfig, private readonly store: VaultNodeStore) {}
	async fetch(request: Request) {
		const path = route(request.url);
		if (path?.node !== this.cfg.nodeId || !path.action.startsWith('witness/')) return reply(null, 404);
		const submit = path.action === 'witness/submit-sth';
		if (request.method !== (submit ? 'POST' : 'GET')) return reply(null, 405);
		try {
			const input = submit ? tuple(await readBody(request), 3) : null;
			// Authenticate the signed STH before acquiring the global witness lock.
			const verifiedNext = input ? verifySth(this.cfg, input[0]) : null;
			if (input) requireValid(Array.isArray(input[1]) && Array.isArray(input[2]));
			const result = await this.store.withWitnessTransaction(async tx => {
				let signed = await tx.get('witness', 'sth') as SignedSth | null;
				const old = signed?.[0];
				let changed = false;
				if (input && verifiedNext) {
					const next = verifiedNext;
					if (old) {
						requireValid(old[0] === next[0][0] && old[4] === next[0][4]);
						if (old[1] === next[0][1]) requireValid(sameCbor(old, next[0]));
					}
					const [proof, events] = input.slice(1);
					const size = old?.[1] ?? 0;
					requireValid(Array.isArray(proof) && verifyConsistencyProof(size, next[0][1], old?.[2] ?? sha256(new Uint8Array()), next[0][2], proof));
					requireValid(Array.isArray(events) && events.length === next[0][1] - size);
					const frontier = (await tx.get('witness', 'frontier') ?? []) as (Uint8Array | null)[];
					let root = old?.[3] ?? new SparseMerkleTree(this.cfg.origin, 'kt-account').root;
					for (const event of events) root = await replayEvent(this.cfg, tx, event, root, frontier);
					const log = frontier.reduce<Uint8Array | null>((acc, part) => part && acc ? inner(part, acc) : part ?? acc, null);
					requireValid(sameCbor(root, next[0][3]) && sameCbor(log ?? sha256(new Uint8Array()), next[0][2]));
					changed = !old || old[1] !== next[0][1];
					if (changed) {
						signed = next;
						tx.put('witness', 'sth', next);
						tx.put('witness', 'frontier', frontier);
					}
				}
				requireValid(signed);
				const last = await tx.get('witness', 'fresh') as readonly [readonly [string, string, number, number, Uint8Array], HybridPair] | null;
				const now = (this.cfg.now ?? Date.now)();
				if (!changed && last && now < last[0][3] + 300000) return [signed, last];
				const issued = Math.max(now, last?.[0][3] ?? 0);
				const body = [name(this.cfg.setId), this.cfg.nodeId, (last?.[0][2] ?? 0) + 1, issued, hashStructure(signed[0])] as const;
				const fresh = [body, hybridSign(this.cfg.origin, 'kt-fresh', body, this.cfg.witnessSecret)] as const;
				tx.put('history', String(body[2]), fresh, now + 7 * 86400000);
				if (body[2] > 64) tx.delete('history', String(body[2] - 64));
				tx.put('witness', 'fresh', fresh);
				return [signed, fresh];
			});
			return reply(result);
		} catch {
			return reply(null, 400);
		}
	}
}
