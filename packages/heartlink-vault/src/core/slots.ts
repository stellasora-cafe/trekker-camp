/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { evaluateShare, hashStructure, hybridSign, hybridVerify, randomBytes, requireValid, sameCbor, verifyVaultConfirmMac } from '@trekker-camp/heartlink-crypto';
import type { Cbor, NodeId } from '@trekker-camp/heartlink-crypto';
import { binary, integer, name, nodes, pair, tuple } from './protocol.js';
import type { NodeConfig } from './protocol.js';
import type { Transaction } from './store.js';

export type Binding = readonly [string, string, number, number, Uint8Array, Uint8Array, Uint8Array];
type Challenge = readonly [requestId: string, nonce: Uint8Array, expiresAt: number];
type StoredSlot = readonly [
	binding: Binding, shareScalar: Uint8Array, commitmentPoint: Uint8Array, resetAuthHash: Uint8Array,
	maxAttempts: number, remainingAttempts: number, nextAllowedAt: number, locked: boolean, activeChallenge: Challenge | null,
];

async function readSlot(tx: Transaction, key: 'active' | 'pending') {
	const record = await tx.get('slot', key) as StoredSlot | null;
	if (!record) return null;
	const [binding, shareScalar, commitmentPoint, resetAuthHash, maxAttempts, remainingAttempts, nextAllowedAt, locked, activeChallenge] = record;
	return { binding, shareScalar, commitmentPoint, resetAuthHash, maxAttempts, remainingAttempts, nextAllowedAt, locked, activeChallenge };
}

type Slot = NonNullable<Awaited<ReturnType<typeof readSlot>>>;

function writeSlot(tx: Transaction, key: string, slot: Slot) {
	const row: StoredSlot = [
		slot.binding, slot.shareScalar, slot.commitmentPoint, slot.resetAuthHash, slot.maxAttempts,
		slot.remainingAttempts, slot.nextAllowedAt, slot.locked, slot.activeChallenge,
	];
	tx.put('slot', key, row);
}

export function parseBinding(input: Cbor): Binding {
	const [user, opId, prev, gen, slot, root, points] = tuple(input, 7);
	requireValid(integer(gen) === integer(prev) + 1);
	return [name(user), name(opId), integer(prev), integer(gen), binary(slot, 48), binary(root, 48), binary(points, 48)];
}
export async function verifyAuthority(cfg: NodeConfig, user: string, role: 'management' | 'full-device', label: string, body: Cbor, auth: Cbor) {
	const [id, signature] = tuple(auth, 2);
	const key = await cfg.authorizedKey(user, role, name(id));
	requireValid(key && hybridVerify(cfg.origin, label, body, pair(signature), key), 'Unauthorized signer');
}
export function nodeReceipt(cfg: NodeConfig, binding: Cbor, phase: string) {
	const body = [binding, cfg.nodeId, phase] as const;
	return [body, hybridSign(cfg.origin, 'vault-receipt', body, cfg.nodeSecret)] as const;
}
export function checkReceipt(cfg: Pick<NodeConfig, 'origin' | 'nodeKeys'>, receipt: Cbor, binding: Cbor, node: NodeId, phase: string) {
	const [body, sig] = tuple(receipt, 2);
	requireValid(sameCbor(body, [binding, node, phase]) && hybridVerify(cfg.origin, 'vault-receipt', body, pair(sig), cfg.nodeKeys[node]));
}

function verifyRejoin(cfg: NodeConfig, user: string, expected: number, binding: Binding, evidence: Cbor, now: number) {
	const peers = nodes.filter(node => node !== cfg.nodeId);
	const attestations = tuple(evidence, 2);
	const hashes = attestations.map((attestation, i) => {
		const [body, signature] = tuple(attestation, 2);
		requireValid(Array.isArray(body) && (body.length === 9 || body.length === 10));
		const [origin, owner, node, gen, slot, root, points, issued, expires, opNonce] = body;
		requireValid(origin === cfg.origin && owner === user && node === peers[i] && gen === expected);
		if (body.length === 10) requireValid(opNonce === binding[1]);
		requireValid(integer(issued) <= now + 10000 && integer(expires) > now && Number(expires) - Number(issued) <= 60000);
		requireValid(hybridVerify(cfg.origin, 'vault-slot-attestation', body, pair(signature), cfg.nodeKeys[peers[i]]));
		return [binary(slot, 48), binary(root, 48), binary(points, 48)];
	});
	requireValid(sameCbor(hashes[0], hashes[1]) && sameCbor(hashes[0][1], binding[5]));
}

function evalState(tx: Transaction, active: Slot, now: number) {
	if (active.activeChallenge && now >= active.activeChallenge[2]) {
		settle(active, active.activeChallenge[2]);
		writeSlot(tx, 'active', active);
	}
	return [active.locked || active.remainingAttempts < 1, active.remainingAttempts, active.nextAllowedAt];
}

export async function changeSlot(cfg: NodeConfig, tx: Transaction, user: string, action: string, input: Cbor, now: number) {
	if (action === 'status' && Array.isArray(input) && input[0] === 'attest-active' && input[1] === 1 && (input.length === 2 || input.length === 3)) {
		const active = await readSlot(tx, 'active');
		if (!active) return null;
		const body = input.length === 3
			? [cfg.origin, user, cfg.nodeId, ...active.binding.slice(3), now, now + 60000, name(input[2])]
			: [cfg.origin, user, cfg.nodeId, ...active.binding.slice(3), now, now + 60000];
		const signature = hybridSign(cfg.origin, 'vault-slot-attestation', body, cfg.nodeSecret);
		// Rejoin evidence is exactly a signed pair. An ordinary status read can also
		// return the attempt state inside this authenticated channel.
		return input.length === 3 ? [body, signature] : [body, signature, evalState(tx, active, now)];
	}
	if (action === 'status' && sameCbor(input, ['eval-state', 1])) {
		const active = await readSlot(tx, 'active');
		if (!active) return null;
		return evalState(tx, active, now);
	}
	if (action === 'status') return tx.get('receipt', name(tuple(input, 1)[0]));
	const preparing = action === 'register' || action === 'replace';
	requireValid(Array.isArray(input));
	const args = tuple(input, preparing ? (input.length === 7 ? 7 : 6) : action === 'activate' && input.length === 2 ? 2 : 3);
	const binding = parseBinding(args[0]);
	const [, opId, expected, generation] = binding;
	requireValid(binding[0] === user);
	const previous = await tx.get('receipt', opId);
	const active = await readSlot(tx, 'active');
	const pending = await readSlot(tx, 'pending');
	if (preparing) {
		const [, key, points, reset, slotBody, auth] = args;
		const secret = binary(key, 32);
		const commitment = binary(tuple(points, 3)[nodes.indexOf(cfg.nodeId)], 32);
		binary(reset, 48);
		const [owner, slotId, gen, provider, profile, signedPoints] = tuple(slotBody, 7);
		name(slotId);
		requireValid(owner === user && gen === generation && provider === cfg.providerId && profile === cfg.profileId);
		requireValid(sameCbor(signedPoints, points));
		requireValid(sameCbor(hashStructure(points), binding[6]) && sameCbor(hashStructure(slotBody), binding[4]));
		await verifyAuthority(cfg, user, 'management', 'vault-slot', [binding, cfg.nodeId, reset], auth);
		requireValid(action === (expected === 0 ? 'register' : 'replace'));
		const fingerprint = hashStructure([action, binding, key, points, reset]);
		const prior = await tx.get('receipt', opId + '/prepare');
		if (prior) {
			const [hash, receipt] = tuple(prior, 2);
			requireValid(sameCbor(hash, fingerprint));
			// Older stores may still have a prepare receipt for a deleted slot.
			requireValid((pending && sameCbor(pending.binding, binding)) || await tx.get('receipt', opId + '/active'));
			return receipt;
		}
		const retired = Number(await tx.get('slot', 'retired') ?? 0);
		requireValid(!previous && !pending && generation > retired);
		if (!active && retired === 0 && expected > 0) verifyRejoin(cfg, user, expected, binding, args[6], now);
		else requireValid(expected === (active?.binding[3] ?? retired));
		// Verify canonical scalar and its exact registered public point.
		evaluateShare(cfg.origin, secret, commitment, commitment, binding);
		const budget = cfg.maxAttempts ?? 7;
		const slot: StoredSlot = [binding, secret, commitment, binary(reset, 48), budget, budget, 0, false, null];
		const receipt = nodeReceipt(cfg, binding, 'prepared');
		tx.put('slot', 'pending', slot);
		tx.put('receipt', opId + '/prepare', [fingerprint, receipt]);
		tx.put('receipt', opId, receipt);
		return receipt;
	}
	if (action === 'activate') {
		const finalizing = args.length === 3;
		if (finalizing) requireValid(args[2] === 'finalize');
		const receipts = tuple(args[1], 3);
		nodes.forEach((node, i) => checkReceipt(cfg, receipts[i], binding, node, finalizing ? 'activation-ready' : 'prepared'));
		const ready = await tx.get('receipt', opId + '/ready');
		if (!finalizing) {
			if (ready) {
				checkReceipt(cfg, ready, binding, cfg.nodeId, 'activation-ready');
				return ready;
			}
			// An operation finalized before the readiness barrier was introduced
			// can supply its durable activation as the local decision on replay.
			requireValid((pending && sameCbor(pending.binding, binding)) || (active && sameCbor(active.binding, binding)));
			const receipt = nodeReceipt(cfg, binding, 'activation-ready');
			tx.put('receipt', opId + '/ready', receipt);
			if (pending && sameCbor(pending.binding, binding)) tx.put('receipt', opId, receipt);
			return receipt;
		}
		const done = await tx.get('receipt', opId + '/active');
		if (done) {
			checkReceipt(cfg, done, binding, cfg.nodeId, 'active');
			return done;
		}
		requireValid(ready && pending && sameCbor(pending.binding, binding));
		writeSlot(tx, 'active', pending);
		tx.delete('slot', 'pending');
		if (expected > 0) tx.put('slot', 'retired', expected);
		const receipt = nodeReceipt(cfg, binding, 'active');
		tx.put('receipt', opId + '/active', receipt);
		tx.put('receipt', opId, receipt);
		return receipt;
	}
	const target = args[1];
	requireValid(target === 'active' || target === 'pending');
	await verifyAuthority(cfg, user, 'management', 'vault-destroy', [binding, target], args[2]);
	const cancelOwnPrepare = target === 'pending' && pending && sameCbor(binding, pending.binding);
	if (previous && !cancelOwnPrepare) {
		checkReceipt(cfg, previous, [binding, target], cfg.nodeId, 'destroyed');
		return previous;
	}
	const slot = target === 'active' ? active : pending;
	requireValid(slot && sameCbor([user, ...slot.binding.slice(2)], [user, ...binding.slice(2)]));
	if (target === 'active') {
		requireValid(!pending);
		tx.put('slot', 'retired', generation);
	} else {
		const pendingId = slot.binding[1];
		requireValid(!await tx.get('receipt', pendingId + '/ready'));
		tx.delete('receipt', pendingId + '/prepare');
		tx.put('receipt', pendingId, nodeReceipt(cfg, slot.binding, 'destroyed'));
	}
	tx.delete('slot', target);
	const receipt = nodeReceipt(cfg, [binding, target], 'destroyed');
	tx.put('receipt', opId, receipt);
	return receipt;
}

function settle(slot: Slot, time: number) {
	slot.nextAllowedAt = time + 1000 * Math.min(2 ** (slot.maxAttempts - slot.remainingAttempts - 1), 3600);
	slot.locked = slot.remainingAttempts === 0;
	slot.activeChallenge = null;
}

export async function evaluatePin(cfg: NodeConfig, tx: Transaction, user: string, input: Cbor, now: number) {
	const [gen, request, point, bindingHash] = tuple(input, 4);
	const requestId = name(request);
	const blinded = binary(point, 32);
	const slot = await readSlot(tx, 'active');
	requireValid(slot && slot.binding[3] === gen && sameCbor(bindingHash, hashStructure(slot.binding)));
	if (slot.activeChallenge && now >= slot.activeChallenge[2]) {
		settle(slot, slot.activeChallenge[2]);
		writeSlot(tx, 'active', slot);
	}
	if (slot.locked) return null;
	const key = gen + '/' + requestId;
	const reqHash = hashStructure(input);
	const prior = await tx.get('eval', key);
	if (prior) {
		const [hash, result] = tuple(prior, 2);
		requireValid(sameCbor(hash, reqHash));
		return result;
	}
	if (slot.activeChallenge || slot.nextAllowedAt > now || slot.remainingAttempts < 1) return null;
	const index = nodes.indexOf(cfg.nodeId) + 1;
	const context = [cfg.origin, user, gen, index, requestId, blinded];
	const { evaluatedElement, dleqProof } = evaluateShare(cfg.origin, slot.shareScalar, slot.commitmentPoint, blinded, context);
	const nonce = randomBytes(32);
	const result = [evaluatedElement, dleqProof, nonce];
	slot.remainingAttempts--;
	slot.activeChallenge = [requestId, nonce, now + 60000];
	writeSlot(tx, 'active', slot);
	tx.put('eval', key, [reqHash, result], now + 120000);
	return result;
}

export async function confirmPin(cfg: NodeConfig, tx: Transaction, user: string, challengeId: Cbor, input: Cbor, now: number) {
	const slot = await readSlot(tx, 'active');
	const challenge = slot?.activeChallenge;
	if (!slot || !challenge || !sameCbor(challengeId, [slot.binding[3], challenge[0]])) return false;
	let valid = false;
	if (now < challenge[2] && Array.isArray(input) && input.length === 2 && input.every(v => v instanceof Uint8Array)) {
		valid = verifyVaultConfirmMac(slot.resetAuthHash, input[0], cfg.origin, [user, slot.binding[3], cfg.nodeId, challenge[0], challenge[1]], input[1]);
	}
	if (valid) {
		slot.remainingAttempts = slot.maxAttempts;
		slot.nextAllowedAt = 0;
		slot.locked = false;
		slot.activeChallenge = null;
	} else {
		settle(slot, Math.min(now, challenge[2]));
	}
	writeSlot(tx, 'active', slot);
	if (!valid && Array.isArray(input) && sameCbor(input, ['eval-state', 1])) return evalState(tx, slot, now);
	return valid;
}
