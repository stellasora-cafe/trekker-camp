/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { hashStructure, hybridSign, requireValid, sameCbor } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import { binary, integer, name, nodes, pair, tuple } from './protocol.js';
import type { NodeConfig } from './protocol.js';
import { checkReceipt, nodeReceipt, verifyAuthority } from './slots.js';
import type { Transaction } from './store.js';

export const emptyHead = [0, 0, new Uint8Array(48)] as const;
export type Head = readonly [number, number, Uint8Array];
export function parseHead(value: Cbor): Head {
	const [gen, rev, hash] = tuple(value, 3);
	return [integer(gen), integer(rev), binary(hash, 48)];
}
export async function manifestHead(cfg: NodeConfig, tx: Transaction, user: string, input: Cbor, now: number) {
	requireValid(Array.isArray(input));
	const stored = await tx.get('manifest', 'head');
	const current = stored ? parseHead(tuple(stored, 3)[0]) : emptyHead;
	const pending = await tx.get('manifest', 'pending');
	if (input[0] === 'read') {
		const [, challenge] = tuple(input, 2);
		const body = [user, binary(challenge, 32), ...current, stored !== null, pending !== null];
		return [body, hybridSign(cfg.origin, 'vault-manifest-read', body, cfg.nodeSecret)];
	}
	const preparing = input[0] === 'prepare';
	const [kind, op, expected, body, auth, transition, receipts] = tuple(input, preparing ? 6 : 7);
	const opId = name(op);
	const [owner, rootGen, revision, prevHash, pageRoot] = tuple(body, 5);
	requireValid((preparing || kind === 'publish') && owner === user);
	binary(pageRoot, 32);
	await verifyAuthority(cfg, user, 'full-device', 'manifest-head', body, auth);
	const signature = pair(tuple(auth, 2)[1]);
	const next: Head = [integer(rootGen), integer(revision), hashStructure([body, signature])];
	const binding = [user, opId, expected, next];
	if (!preparing) {
		const acknowledgements = tuple(receipts, 3);
		nodes.forEach((node, i) => checkReceipt(cfg, acknowledgements[i], binding, node, 'head-prepared'));
	}
	const existing = await tx.get('receipt', opId);
	if (existing) {
		requireValid(sameCbor(tuple(existing, 2)[0], [binding, cfg.nodeId, 'published']));
		requireValid(sameCbor(current, next));
		return preparing ? nodeReceipt(cfg, binding, 'head-prepared') : existing;
	}
	requireValid(preparing ? pending === null || sameCbor(pending, binding) : sameCbor(pending, binding));
	requireValid(sameCbor(current, expected) && sameCbor(prevHash, current[2]));
	if (current[0] === rootGen) {
		requireValid(stored && revision === current[1] + 1 && transition === null);
	} else {
		requireValid(rootGen === current[0] + 1 && revision === 1);
		if (stored) {
			const active = await tx.get('slot', 'active');
			requireValid(Array.isArray(active));
			await verifyAuthority(cfg, user, 'management', 'vault-root-transition', [binding, active[0]], transition);
		} else requireValid(transition === null);
	}
	if (preparing) {
		tx.put('manifest', 'pending', binding);
		return nodeReceipt(cfg, binding, 'head-prepared');
	}
	tx.delete('manifest', 'pending');
	const receipt = nodeReceipt(cfg, binding, 'published');
	tx.put('manifest', 'head', [next, now, opId]);
	tx.put('receipt', opId, receipt);
	return receipt;
}
