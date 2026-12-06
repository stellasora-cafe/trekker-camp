/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	blindPin, combineAndUnblind, computeVaultConfirmMac, createVaultClientHello, decodeCbor, deriveVaultPinKeys,
	encodeCbor, establishVaultClientSession, hashStructure, hybridSign, hybridVerify, open,
	randomBytes, registrationPinOutput, requireValid, sameCbor, seal, sha384, splitOprfSecret, toBase64Url, verifyConsistencyProof, verifyDleqProof,
} from '@trekker-camp/heartlink-crypto';
import type { Cbor, HybridPair, NodeId, Sealed, ServerHello, ShareResponse, VaultRecord } from '@trekker-camp/heartlink-crypto';
import { parseHead } from './manifest.js';
import type { Head } from './manifest.js';
import { binary, id, integer, nodes, pair, prefix, readBody, tuple } from './protocol.js';
import type { Operation } from './protocol.js';
import { checkReceipt } from './slots.js';
import type { Binding } from './slots.js';
import { verifySth } from './witness-engine.js';
import type { SignedSth, WitnessConfig } from './witness-engine.js';

export interface ClientConfig {
	origin: string;
	userId: string;
	providerId: string;
	profileId: string;
	nodeKeys: Record<NodeId, HybridPair>;
	ticket(node: NodeId, op: Operation): Promise<Cbor>;
	transport?: typeof fetch;
	timeoutMs?: number;
}
export interface Signer { keyId: string; secret: HybridPair }

async function requireEveryNode<T>(requests: Promise<T>[]) {
	const results = await Promise.allSettled(requests);
	return results.map(result => {
		if (result.status === 'rejected') throw result.reason;
		return result.value;
	});
}

export interface PinRegistration {
	binding: Binding;
	slotId: string;
	commitments: readonly Uint8Array[];
	wrappedBK: Sealed;
}

function slotBody(config: ClientConfig, meta: Omit<PinRegistration, 'binding'>, generation: number) {
	return [config.userId, meta.slotId, generation, config.providerId, config.profileId, meta.commitments, meta.wrappedBK];
}

export interface PinChange {
	registration: PinRegistration;
	// Encrypted by BK for resuming an interrupted three-node prepare. Store only
	// on the trusted device, and discard immediately after activation.
	localJournal: Sealed;
}
interface ChangeOptions {
	pin: string;
	bk: Uint8Array;
	rootBlobHash: Uint8Array;
	management: Signer;
	savePending: (change: PinChange) => Promise<void>;
}

export interface WitnessPin {
	sth: SignedSth;
	statements: readonly Cbor[];
}
export interface FreshnessOptions extends Pick<WitnessConfig, 'logId' | 'keyId' | 'directoryKey' | 'setId'> {
	witnessKeys: Record<'cf' | 'vercel', HybridPair>;
	previous: WitnessPin | null;
	consistency(oldSize: number, newSize: number): Promise<readonly Uint8Array[]>;
	// Durable compare-and-swap. Reject if another tab advanced the pin.
	save(expected: WitnessPin | null, next: WitnessPin): Promise<void>;
	now?: number;
}
export class ThresholdVaultClient {
	constructor(readonly config: ClientConfig) {}
	private async send(node: NodeId, action: string, body?: Cbor) {
		const cfg = this.config;
		const request = new Request(new URL(prefix + node + '/' + action, cfg.origin), {
			method: body === undefined ? 'GET' : 'POST', headers: { 'x-heartlink-user': cfg.userId, 'content-type': 'application/cbor' },
			body: body === undefined ? undefined : encodeCbor(body), redirect: 'error', signal: AbortSignal.timeout(cfg.timeoutMs ?? 20000),
		});
		const response = await (cfg.transport ?? fetch)(request);
		requireValid(response.ok, 'Vault node unavailable');
		return readBody(response);
	}
	async channel(node: NodeId, operation: Operation) {
		const cfg = this.config;
		const client = createVaultClientHello(cfg.userId, node, cfg.providerId, cfg.profileId);
		const ticket = await cfg.ticket(node, operation);
		const hello = await this.send(node, 'hello', [operation, ticket, client]) as ServerHello;
		requireValid(hello[0][6] <= Date.now() + 120000);
		const { ciphertext, session } = establishVaultClientSession(cfg.origin, client, hello, cfg.nodeKeys[node]);
		let kem: Uint8Array | null = ciphertext;
		return {
			close: () => session.close(),
			call: async (action: Operation, payload: Cbor) => {
				const outbound = await session.encrypt(action, encodeCbor(payload));
				const envelope = [hello[0][4], kem, outbound];
				kem = null;
				const response = await this.send(node, action, envelope);
				const clear = await session.decrypt(action, response as VaultRecord);
				try {
					const result = decodeCbor(clear);
					requireValid(!(result instanceof Map && result.has('error')), 'Vault operation rejected');
					return result;
				} finally {
					clear.fill(0);
				}
			},
		};
	}
	async call(node: NodeId, action: Operation, payload: Cbor) {
		const channel = await this.channel(node, action);
		try {
			return await channel.call(action, payload);
		} finally {
			channel.close();
		}
	}
	registerPin(opts: ChangeOptions) {
		return this.change(0, opts);
	}
	rotatePin(expectedActiveGen: number, opts: ChangeOptions) {
		requireValid(expectedActiveGen > 0);
		return this.change(expectedActiveGen, opts);
	}
	private async change(expected: number, opts: ChangeOptions) {
		const cfg = this.config;
		requireValid(typeof opts.savePending === 'function', 'Durable PIN journal required');
		const { secret, shares } = splitOprfSecret();
		const y = registrationPinOutput(opts.pin, secret);
		const gen = expected + 1;
		const slotId = id();
		const { wrappingKey: key, resetAuthKeys } = await deriveVaultPinKeys(y, cfg.origin, cfg.userId, slotId, gen, cfg.providerId, nodes);
		let change: PinChange;
		try {
			const wrappedBK = await seal(key, cfg.origin, ['pin-slot', cfg.userId, slotId, gen, cfg.providerId], binary(opts.bk, 32));
			const commitments = shares.map(s => s.commitment);
			const shards = shares.map((s, i) => [s.secretShare, sha384(resetAuthKeys[i])]);
			const meta = { slotId, commitments, wrappedBK };
			const binding: Binding = [cfg.userId, id(), expected, gen, hashStructure(slotBody(cfg, meta, gen)), binary(opts.rootBlobHash, 48), hashStructure(commitments)];
			const clear = encodeCbor(shards.map(([share, digest], i) => [
				share, digest, [opts.management.keyId, hybridSign(cfg.origin, 'vault-slot', [binding, nodes[i], digest], opts.management.secret)],
			]));
			try {
				change = { registration: { binding, ...meta }, localJournal: await seal(opts.bk, cfg.origin, ['vault-local-prepare', binding], clear) };
			} finally {
				clear.fill(0);
			}
		} finally {
			secret.fill(0);
			y.fill(0);
			key.fill(0);
			resetAuthKeys.forEach(k => k.fill(0));
			shares.forEach(s => s.secretShare.fill(0));
		}
		await opts.savePending(change);
		return this.resumePinChange(opts.bk, change);
	}
	async resumePinChange(bk: Uint8Array, change: PinChange) {
		const cfg = this.config;
		const meta = change.registration;
		const { binding } = meta;
		const bytes = await open(bk, cfg.origin, ['vault-local-prepare', binding], change.localJournal);
		const shares = tuple(decodeCbor(bytes), 3);
		bytes.fill(0);
		const shards = shares.map(row => tuple(row, 3));
		const action = binding[2] === 0 ? 'register' : 'replace';
		// Refresh time-bound rejoin evidence on every journal replay.
		let attestations: Cbor[] = [];
		const prepare = async (node: NodeId, i: number) => {
			const [share, reset, auth] = shards[i];
			const request: Cbor[] = [binding, share, meta.commitments, reset, slotBody(cfg, meta, binding[3]), auth];
			if (action === 'replace' && attestations[i] === null) request.push(attestations.filter((_, j) => j !== i));
			const receipt = await this.call(node, action, request);
			checkReceipt(cfg, receipt, binding, node, 'prepared');
			return receipt;
		};
		try {
			if (action === 'replace') attestations = await requireEveryNode(nodes.map(node => this.call(node, 'status', ['attest-active', 1, binding[1]])));
			const first = await prepare('vps', 0);
			const receipts = [first, ...await requireEveryNode([prepare('cf', 1), prepare('vercel', 2)])];
			const decisions = await requireEveryNode(nodes.map(async node => {
				const receipt = await this.call(node, 'activate', [binding, receipts]);
				checkReceipt(cfg, receipt, binding, node, 'activation-ready');
				return receipt;
			}));
			await requireEveryNode(nodes.map(async node => {
				const receipt = await this.call(node, 'activate', [binding, decisions, 'finalize']);
				checkReceipt(cfg, receipt, binding, node, 'active');
			}));
			return meta;
		} finally {
			shards.forEach(([share]) => binary(share).fill(0));
		}
	}
	private async evalStates() {
		const results = await Promise.allSettled(nodes.map(async node => {
			const reply = await this.call(node, 'status', ['eval-state', 1]);
			if (!Array.isArray(reply) || reply.length !== 3) return null;
			return { node, locked: Boolean(reply[0]), remaining: Number(reply[1]), nextAllowedAt: Number(reply[2]) };
		}));
		return results.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : []);
	}
	async recoverWithPin(pin: string, meta: PinRegistration, order?: readonly NodeId[]) {
		const cfg = this.config;
		const gen = meta.binding[3];
		const hash = hashStructure(slotBody(cfg, meta, gen));
		requireValid(meta.binding[0] === cfg.userId && sameCbor(hash, meta.binding[4]) && sameCbor(hashStructure(meta.commitments), meta.binding[6]));
		const bindingHash = hashStructure(meta.binding);
		const { blindFactor, blindedElement } = blindPin(pin);
		const requestId = id();
		const ask = async (node: NodeId) => {
			for (let attempt = 0; attempt < 2; attempt++) {
				const channel = await this.channel(node, 'eval');
				let reply: Cbor;
				try {
					reply = await channel.call('eval', [gen, requestId, blindedElement, bindingHash]);
				} catch (error) {
					channel.close();
					const msg = error instanceof Error ? error.message : '';
					// Retry once on dropped transport response using the same idempotent requestId.
					if (attempt === 0 && msg !== 'Vault operation rejected') continue;
					throw error;
				}
				try {
					const [point, proof, nonce] = tuple(reply, 3);
					const index = nodes.indexOf(node) + 1;
					const share: ShareResponse = {
						index, commitment: meta.commitments[index - 1], evaluatedElement: binary(point, 32), dleqProof: pair(proof),
						context: [cfg.origin, cfg.userId, gen, index, requestId, blindedElement],
					};
					requireValid(verifyDleqProof(cfg.origin, share.commitment, blindedElement, share.evaluatedElement, share.dleqProof, share.context));
					return { channel, node, share, nonce: binary(nonce, 32) };
				} catch (error) {
					channel.close();
					throw error;
				}
			}
			throw new Error('Vault node unavailable');
		};
		const selected: Awaited<ReturnType<typeof ask>>[] = [];
		let y: Uint8Array | undefined;
		let wrapping: Uint8Array | undefined;
		let resetAuthKeys: Uint8Array[] | undefined;
		try {
			let queue: NodeId[];
			if (order) {
				queue = [...new Set([...order, ...nodes])];
			} else {
				const states = await this.evalStates().catch(() => []);
				const byNode = new Map(states.map(s => [s.node, s]));
				const now = Date.now();
				queue = [...nodes].sort((a, b) => {
					const sa = byNode.get(a);
					const sb = byNode.get(b);
					if (!sa || !sb) return nodes.indexOf(a) - nodes.indexOf(b);
					const aReady = !sa.locked && sa.nextAllowedAt <= now ? 1 : 0;
					const bReady = !sb.locked && sb.nextAllowedAt <= now ? 1 : 0;
					if (aReady !== bReady) return bReady - aReady;
					if (sa.remaining !== sb.remaining) return sb.remaining - sa.remaining;
					if (sa.nextAllowedAt !== sb.nextAllowedAt) return sa.nextAllowedAt - sb.nextAllowedAt;
					return nodes.indexOf(a) - nodes.indexOf(b);
				});
			}
			while (selected.length < 2 && queue.length) {
				const batch = queue.splice(0, 2 - selected.length);
				for (const result of await Promise.allSettled(batch.map(ask))) if (result.status === 'fulfilled') selected.push(result.value);
			}
			if (selected.length < 2) {
				const states = await this.evalStates().catch(() => []);
				if (states.filter(s => s.locked).length >= 2) throw new Error('PIN_LOCKED');
				throw new Error('PIN_UNAVAILABLE');
			}
			y = combineAndUnblind(cfg.origin, blindFactor, selected.map(r => r.share), blindedElement);
			const derived = await deriveVaultPinKeys(y, cfg.origin, cfg.userId, meta.slotId, gen, cfg.providerId, selected.map(r => r.node));
			wrapping = derived.wrappingKey;
			resetAuthKeys = derived.resetAuthKeys;
			let bk: Uint8Array;
			try {
				bk = await open(wrapping, cfg.origin, ['pin-slot', cfg.userId, meta.slotId, gen, cfg.providerId], meta.wrappedBK);
			} catch (err) {
				await Promise.allSettled(selected.map(({ channel }) => channel.call('confirm', null)));
				const states = await this.evalStates().catch(() => []);
				if (states.filter(s => s.locked).length >= 2) throw new Error('PIN_LOCKED');
				if (states.length >= 2) {
					// Maximum 2-of-3 pairs drawable from sorted unlocked counts [a >= b >= c]:
					// exact 2-matching upper bound is min(b + c, floor((a + b + c) / 2)).
					const sorted = states.map(s => (s.locked ? 0 : Math.max(0, s.remaining))).sort((a, b) => b - a);
					const rest = (sorted[1] ?? 0) + (sorted[2] ?? 0);
					const remaining = Math.min(rest, Math.floor((sorted[0] + rest) / 2));
					const pinErr = Object.assign(new Error(`PIN_WRONG:${remaining}`), { cause: err, remainingAttempts: remaining });
					throw pinErr;
				}
				throw err;
			}
			const keys = resetAuthKeys;
			// A lost acknowledgement must not discard a locally authenticated BK.
			await Promise.allSettled(selected.map(async ({ channel, node, nonce }, i) => {
				const key = keys[i];
				const mac = computeVaultConfirmMac(key, cfg.origin, [cfg.userId, gen, node, requestId, nonce]);
				requireValid(await channel.call('confirm', [key, mac]) === true);
			}));
			return bk;
		} finally {
			blindFactor.fill(0);
			y?.fill(0);
			wrapping?.fill(0);
			resetAuthKeys?.forEach(k => k.fill(0));
			selected.forEach(r => r.channel.close());
		}
	}
	async publishManifestHead(expected: Head, body: Cbor, signer: Signer, opId?: string, transition: Cbor = null) {
		const cfg = this.config;
		const signature = hybridSign(cfg.origin, 'manifest-head', body, signer.secret);
		const [, gen, rev] = tuple(body, 5);
		const next = parseHead([gen, rev, hashStructure([body, signature])]);
		opId ??= toBase64Url(hashStructure([cfg.userId, expected, next]));
		const binding = [cfg.userId, opId, expected, next];
		const fields = [opId, expected, body, [signer.keyId, signature], transition];
		const prepare = async (node: NodeId) => {
			const receipt = await this.call(node, 'manifest-head', ['prepare', ...fields]);
			checkReceipt(cfg, receipt, binding, node, 'head-prepared');
			return receipt;
		};
		const first = await prepare('vps');
		const receipts = [first, ...await requireEveryNode([prepare('cf'), prepare('vercel')])];
		await requireEveryNode(nodes.map(async node => {
			const receipt = await this.call(node, 'manifest-head', ['publish', ...fields, receipts]);
			checkReceipt(cfg, receipt, binding, node, 'published');
		}));
		return next;
	}
	async readVerifiedManifestHead() {
		const cfg = this.config;
		const challenge = randomBytes(32);
		const results = await Promise.allSettled(nodes.map(async node => {
			const [body, signature] = tuple(await this.call(node, 'manifest-head', ['read', challenge]), 2);
			const [user, nonce, gen, rev, hash, initialized, pending] = tuple(body, 7);
			requireValid(user === cfg.userId && sameCbor(nonce, challenge) && typeof initialized === 'boolean' && typeof pending === 'boolean');
			requireValid(hybridVerify(cfg.origin, 'vault-manifest-read', body, pair(signature), cfg.nodeKeys[node]));
			return { head: parseHead([gen, rev, hash]), initialized, pending };
		}));
		const heads = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
		requireValid(heads.length >= 2 && !heads.some(h => h.pending), 'Manifest heads disagree or publication is pending');
		const agreed = heads.find(candidate =>
			heads.filter(h => h.initialized === candidate.initialized && sameCbor(h.head, candidate.head)).length >= 2,
		);
		requireValid(agreed, 'Manifest heads disagree or publication is pending');
		return { head: agreed.head, initialized: agreed.initialized };
	}
	async fetchWitnessedFreshness(opts: FreshnessOptions) {
		const cfg = this.config;
		const now = opts.now ?? Date.now();
		const responses = await Promise.all((['cf', 'vercel'] as const).map(async (node, i) => {
			const [signed, statement] = tuple(await this.send(node, 'witness/freshness'), 2);
			const sth = verifySth({ ...opts, origin: cfg.origin }, signed);
			const [body, signature] = tuple(statement, 2);
			const [set, witness, sequence, issued, digest] = tuple(body, 5);
			requireValid(set === opts.setId && witness === node && integer(sequence) > 0 && sameCbor(digest, hashStructure(sth[0])));
			requireValid(integer(issued) >= now - 360000 && Number(issued) <= now + 60000);
			requireValid(hybridVerify(cfg.origin, 'kt-fresh', body, pair(signature), opts.witnessKeys[node]));
			if (opts.previous) {
				const prev = tuple(tuple(opts.previous.statements[i], 2)[0], 5);
				requireValid(integer(sequence) >= integer(prev[2]) && integer(issued) >= integer(prev[3]));
				if (sequence === prev[2]) requireValid(sameCbor(statement, opts.previous.statements[i]));
			}
			return { sth, statement };
		}));
		const sth = responses[0].sth;
		requireValid(sameCbor(sth[0], responses[1].sth[0]));
		const old = opts.previous?.sth[0];
		if (old) {
			requireValid(old[0] === sth[0][0] && old[4] === sth[0][4]);
			if (old[1] === sth[0][1]) requireValid(sameCbor(old, sth[0]));
			else requireValid(verifyConsistencyProof(old[1], sth[0][1], old[2], sth[0][2], await opts.consistency(old[1], sth[0][1])));
		}
		const next = { sth, statements: responses.map(r => r.statement) };
		await opts.save(opts.previous, next);
		return next;
	}
}
