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
import { checkReceipt, parseBinding } from './slots.js';
import type { Binding } from './slots.js';
import { verifySth } from './witness-engine.js';
import type { SignedSth, WitnessConfig } from './witness-engine.js';

export interface ClientConfig {
	origin: string;
	userId: string;
	providerId: string;
	profileId: string;
	nodeKeys: Record<NodeId, HybridPair>;
	// A site relay can forward the public client hello with its one-use ticket.
	ticket(node: NodeId, op: Operation, clientHello: Cbor): Promise<Cbor | { hello: ServerHello }>;
	transport?: typeof fetch;
	timeoutMs?: number;
}
export interface Signer { keyId: string; secret: HybridPair }
interface EvalState { node: NodeId; locked: boolean; remaining: number; nextAllowedAt: number; latency: number }

async function requireEveryNode<T>(requests: Promise<T>[]) {
	const results = await Promise.allSettled(requests);
	return results.map(result => {
		if (result.status === 'rejected') throw result.reason;
		return result.value;
	});
}

// Ticket issuance can include the node handshake. Count it against the same
// deadline as the read even for an RPC transport that is still awaiting HTTP.
async function beforeDeadline<T>(task: Promise<T>, signal: AbortSignal) {
	let abort!: () => void;
	const timeout = new Promise<never>((_, reject) => {
		abort = () => reject(signal.reason);
		if (signal.aborted) abort();
		else signal.addEventListener('abort', abort, { once: true });
	});
	try {
		return await Promise.race([task, timeout]);
	} finally {
		signal.removeEventListener('abort', abort);
	}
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
// Null asks the client to finish the committed backup directly on the three nodes.
export type RegisterBatch = (registration: PinRegistration, sealed: readonly Cbor[]) => Promise<Cbor>;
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
	private attemptSnapshot?: { binding: readonly Cbor[]; states: EvalState[]; time: number };
	private prepared?: Awaited<ReturnType<ThresholdVaultClient['deriveRegistration']>>;
	private readonly ready: Awaited<ReturnType<ThresholdVaultClient['openChannel']>>[] = [];
	constructor(readonly config: ClientConfig) {}

	// Handshakes are independent of the PIN. Never send a share or an evaluation here.
	async warmup(operation: 'eval' | 'register' | 'replace' | 'status' | 'manifest-head') {
		const results = await Promise.allSettled(nodes.map(node => this.openChannel(node, operation)));
		for (const result of results) if (result.status === 'fulfilled') this.ready.push(result.value);
	}

	takeWarmup(source: ThresholdVaultClient) {
		requireValid(source.config.origin === this.config.origin && source.config.userId === this.config.userId &&
			source.config.profileId === this.config.profileId && source.config.providerId === this.config.providerId &&
			nodes.every(node => sameCbor(source.config.nodeKeys[node], this.config.nodeKeys[node])));
		this.ready.push(...source.ready.splice(0));
		this.attemptSnapshot = source.attemptSnapshot;
		source.attemptSnapshot = undefined;
		this.prepared?.clear();
		this.prepared = source.prepared;
		source.prepared = undefined;
	}

	close() {
		this.attemptSnapshot = undefined;
		this.prepared?.clear();
		this.prepared = undefined;
		for (const channel of this.ready.splice(0)) channel.close();
	}

	private async send(node: NodeId, action: string, body?: Cbor, deadline?: AbortSignal) {
		const cfg = this.config;
		const request = new Request(new URL(prefix + node + '/' + action, cfg.origin), {
			method: body === undefined ? 'GET' : 'POST', headers: { 'x-heartlink-user': cfg.userId, 'content-type': 'application/cbor' },
			body: body === undefined ? undefined : encodeCbor(body), redirect: 'error', signal: deadline ?? AbortSignal.timeout(cfg.timeoutMs ?? 20000),
		});
		const response = await (cfg.transport ?? fetch)(request);
		requireValid(response.ok, 'Vault node unavailable');
		return readBody(response);
	}
	async channel(node: NodeId, operation: Operation, deadline?: AbortSignal) {
		const index = this.ready.findIndex(ch => ch.node === node && ch.operation === operation);
		if (index >= 0) {
			const [cached] = this.ready.splice(index, 1);
			if (cached.expires > Date.now() + 5000) return cached;
			cached.close();
		}
		return this.openChannel(node, operation, deadline);
	}

	private async openChannel(node: NodeId, operation: Operation, deadline?: AbortSignal) {
		const cfg = this.config;
		const client = createVaultClientHello(cfg.userId, node, cfg.providerId, cfg.profileId);
		const handshake = deadline ?? AbortSignal.timeout(cfg.timeoutMs ?? 8000);
		const ticket = await beforeDeadline(cfg.ticket(node, operation, client), handshake);
		const hello = ticket && typeof ticket === 'object' && 'hello' in ticket
			? ticket.hello : await this.send(node, 'hello', [operation, ticket, client], handshake) as ServerHello;
		requireValid(hello[0][6] <= Date.now() + 120000);
		const { ciphertext, session } = establishVaultClientSession(cfg.origin, client, hello, cfg.nodeKeys[node]);
		let kem: Uint8Array | null = ciphertext;
		const wrap = async (action: Operation, payload: Cbor) => {
			const clear = encodeCbor(payload);
			try {
				const outbound = await session.encrypt(action, clear);
				const envelope = [hello[0][4], kem, outbound] as const;
				kem = null;
				return envelope;
			} finally {
				clear.fill(0);
			}
		};
		const unwrap = async (action: Operation, response: Cbor) => {
			const clear = await session.decrypt(action, response as VaultRecord);
			try {
				const result = decodeCbor(clear);
				requireValid(!(result instanceof Map && result.has('error')), 'Vault operation rejected');
				return result;
			} finally {
				clear.fill(0);
			}
		};
		return {
			node, operation, expires: hello[0][6], wrap, unwrap, close: () => session.close(),
			call: async (action: Operation, payload: Cbor, limit = deadline) => {
				const envelope = await wrap(action, payload);
				return unwrap(action, await this.send(node, action, envelope, limit));
			},
		};
	}
	async call(node: NodeId, action: Operation, payload: Cbor) {
		const readOnly = action === 'status' || (action === 'manifest-head' && Array.isArray(payload) && payload[0] === 'read');
		const channel = await this.channel(node, action, readOnly ? AbortSignal.timeout(this.config.timeoutMs ?? 8000) : undefined);
		try {
			return await channel.call(action, payload);
		} finally {
			channel.close();
		}
	}
	// Compute only local, single-use key material while the user confirms a new PIN.
	// Never persist it or send an evaluation. Recheck the final PIN before using it.
	async prepareRegistration(pin: string, generation = 1) {
		this.prepared?.clear();
		this.prepared = await this.deriveRegistration(pin, generation, true);
	}

	private async deriveRegistration(pin: string, gen: number, cache = false) {
		const cfg = this.config;
		const { secret, shares } = splitOprfSecret();
		const slotId = id();
		let y: Uint8Array | undefined;
		let derived: Awaited<ReturnType<typeof deriveVaultPinKeys>> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const clear = () => {
			clearTimeout(timer);
			timer = undefined;
			secret.fill(0);
			y?.fill(0);
			derived?.wrappingKey.fill(0);
			derived?.resetAuthKeys.forEach(k => k.fill(0));
			shares.forEach(s => s.secretShare.fill(0));
		};
		try {
			y = registrationPinOutput(pin, secret);
			derived = await deriveVaultPinKeys(y, cfg.origin, cfg.userId, slotId, gen, cfg.providerId, nodes);
			if (cache) timer = setTimeout(clear, 25000);
			const take = (value: string, generation: number) => {
				if (!timer || !y || generation !== gen) return false;
				clearTimeout(timer);
				timer = undefined;
				let candidate: Uint8Array | undefined;
				try {
					candidate = registrationPinOutput(value, secret);
					return sameCbor(candidate, y);
				} catch (err) {
					clear();
					throw err;
				} finally {
					candidate?.fill(0);
				}
			};
			return { slotId, shares, ...derived, take, clear };
		} catch (err) {
			clear();
			throw err;
		}
	}

	registerPin(opts: ChangeOptions, register?: RegisterBatch) {
		return this.change(0, opts, register);
	}
	rotatePin(expectedActiveGen: number, opts: ChangeOptions, register?: RegisterBatch) {
		requireValid(expectedActiveGen > 0);
		return this.change(expectedActiveGen, opts, register);
	}
	private async change(expected: number, opts: ChangeOptions, register?: RegisterBatch) {
		const cfg = this.config;
		requireValid(typeof opts.savePending === 'function', 'Durable PIN journal required');
		const gen = expected + 1;
		let plan = this.prepared;
		this.prepared = undefined;
		if (!plan || !plan.take(opts.pin, gen)) {
			plan?.clear();
			plan = await this.deriveRegistration(opts.pin, gen);
		}
		const { slotId, shares, wrappingKey: key, resetAuthKeys } = plan;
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
			plan.clear();
		}
		await opts.savePending(change);
		return this.resumePinChange(opts.bk, change, register);
	}
	async resumePinChange(bk: Uint8Array, change: PinChange, register?: RegisterBatch) {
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
		const requestFor = (i: number) => {
			const [share, reset, auth] = shards[i];
			const request: Cbor[] = [binding, share, meta.commitments, reset, slotBody(cfg, meta, binding[3]), auth];
			if (action === 'replace' && attestations[i] === null) request.push(attestations.filter((_, j) => j !== i));
			return request;
		};
		const prepare = async (node: NodeId, i: number) => {
			const receipt = await this.call(node, action, requestFor(i));
			checkReceipt(cfg, receipt, binding, node, 'prepared');
			return receipt;
		};
		try {
			if (register) {
				const channels = await Promise.allSettled(nodes.map(node => this.channel(node, action)));
				try {
					const sealed = await requireEveryNode(channels.map(async (ch, i) => {
						if (ch.status === 'rejected') throw ch.reason;
						return ch.value.wrap(action, [...requestFor(i), 'receipt']);
					}));
					const batch = await register(meta, sealed);
					if (batch !== null) {
						const [results, decisions, confirmations] = tuple(batch, 3).map(row => tuple(row, 3));
						for (const [i, ch] of channels.entries()) {
							requireValid(ch.status === 'fulfilled');
							// A relay in a rolling upgrade can forward the detached receipt along with the record.
							const reply = tuple(results[i], 2);
							const sealedReply = Array.isArray(reply[0]) ? reply[0] : reply;
							checkReceipt(cfg, await ch.value.unwrap(action, sealedReply), binding, nodes[i], 'prepared');
							checkReceipt(cfg, decisions[i], binding, nodes[i], 'activation-ready');
							checkReceipt(cfg, confirmations[i], binding, nodes[i], 'active');
						}
						return meta;
					}
				} finally {
					for (const ch of channels) if (ch.status === 'fulfilled') ch.value.close();
				}
			}
			if (action === 'replace') attestations = await requireEveryNode(nodes.map(node => this.call(node, 'status', ['attest-active', 1, binding[1]])));
			const first = await prepare('vps', 0);
			let pending = requireEveryNode([Promise.resolve(first), prepare('cf', 1), prepare('vercel', 2)]);
			for (const finalizing of [false, true]) {
				// Overlap only the one-use handshakes. Each write still needs all three verified receipts.
				const [previous, ...channels] = await Promise.allSettled([pending, ...nodes.map(node => this.channel(node, 'activate'))] as const);
				const failed = channels.find(r => r.status === 'rejected');
				if (previous.status === 'rejected' || failed) {
					for (const r of channels) if (r.status === 'fulfilled') r.value.close();
					throw previous.status === 'rejected' ? previous.reason : failed?.reason;
				}
				const payload: Cbor[] = [binding, previous.value];
				if (finalizing) payload.push('finalize');
				pending = requireEveryNode(channels.map(async (result, i) => {
					requireValid(result.status === 'fulfilled');
					try {
						const receipt = await result.value.call('activate', payload);
						checkReceipt(cfg, receipt, binding, nodes[i], finalizing ? 'active' : 'activation-ready');
						return receipt;
					} finally {
						result.value.close();
					}
				}));
			}
			await pending;
			return meta;
		} finally {
			shards.forEach(([share]) => binary(share).fill(0));
		}
	}
	// A relay can sequence sealed writes using the public, signed status receipts.
	// Only the originating client can open the registration replies.
	async relayRegistration(rawBinding: Cbor, records: readonly Cbor[]) {
		const cfg = this.config;
		const binding = parseBinding(rawBinding);
		requireValid(binding[0] === cfg.userId && records.length === nodes.length);
		const action = binding[2] === 0 ? 'register' : 'replace';
		const replies: Cbor[] = [];
		const prepare = async (i: number) => {
			const node = nodes[i];
			const result = tuple(await this.send(node, action, tuple(records[i], 3)), 2);
			// Legacy nodes send just the sealed record [sequence, ciphertext].
			const detached = Array.isArray(result[0]);
			replies[i] = detached ? result[0] : result;
			const receipt = detached ? result[1] : await this.call(node, 'status', [binding[1]]);
			if (!detached) {
				// On replay, a legacy status lookup yields the latest phase. Only the
				// browser can read its original prepare receipt inside the sealed record.
				const phase = tuple(tuple(receipt, 2)[0], 3)[2];
				if (phase === 'activation-ready' || phase === 'active') {
					checkReceipt(cfg, receipt, binding, node, phase);
					return null;
				}
			}
			checkReceipt(cfg, receipt, binding, node, 'prepared');
			return receipt;
		};
		const first = prepare(0);
		const ready = nodes.map(node => this.channel(node, 'activate'));
		const finalize = nodes.map(node => this.channel(node, 'activate'));
		const all = Promise.allSettled([...ready, ...finalize]);
		try {
			const primary = await first;
			if (primary === null) return null;
			const receipts = [primary, ...await requireEveryNode([prepare(1), prepare(2)])];
			if (receipts.includes(null)) return null;
			const decisions = await requireEveryNode(ready.map(async (ch, i) => {
				const receipt = await (await ch).call('activate', [binding, receipts]);
				checkReceipt(cfg, receipt, binding, nodes[i], 'activation-ready');
				return receipt;
			}));
			const confirmations = await requireEveryNode(finalize.map(async (ch, i) => {
				const receipt = await (await ch).call('activate', [binding, decisions, 'finalize']);
				checkReceipt(cfg, receipt, binding, nodes[i], 'active');
				return receipt;
			}));
			return [replies, decisions, confirmations];
		} finally {
			for (const ch of await all) if (ch.status === 'fulfilled') ch.value.close();
		}
	}

	private async evalState(node: NodeId, start: number, supplied?: Cbor): Promise<EvalState> {
		const reply = supplied ?? await this.call(node, 'status', ['eval-state', 1]);
		const [locked, remaining, nextAllowedAt] = tuple(reply, 3);
		requireValid(typeof locked === 'boolean');
		return { node, locked, remaining: integer(remaining), nextAllowedAt: integer(nextAllowedAt), latency: performance.now() - start };
	}
	private async evalStates() {
		const results = await Promise.allSettled(nodes.map(node => this.evalState(node, performance.now())));
		return results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
	}
	async activeSlot(recovering = false) {
		const cfg = this.config;
		const results = await Promise.allSettled(nodes.map(async node => {
			const start = performance.now();
			const reply = await this.call(node, 'status', ['attest-active', 1]);
			if (reply === null) return { binding: null, state: null };
			requireValid(Array.isArray(reply) && (reply.length === 2 || reply.length === 3));
			const [body, signature, supplied] = reply;
			const fields = tuple(body, 9);
			requireValid(sameCbor(fields.slice(0, 3), [cfg.origin, cfg.userId, node]) && integer(fields[7]) <= Date.now() + 10000 &&
				Date.now() < integer(fields[8]) && Number(fields[8]) - Number(fields[7]) <= 60000 &&
				hybridVerify(cfg.origin, 'vault-slot-attestation', fields, pair(signature), cfg.nodeKeys[node]));
			// Older nodes only return the attestation. Keep its vote even when the extra status read fails.
			const state = recovering ? await this.evalState(node, start, supplied).catch(() => null) : null;
			return { binding: fields.slice(3, 7), state };
		}));
		const votes = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
		// A rebuilt node can be empty. Two matching live attestations can authorize
		// both recovery and rejoining it on a PIN change. Never ignore a different live binding.
		const active = votes.some(v => v.binding) ? votes.filter(v => v.binding) : votes;
		requireValid(active.length >= 2 && active.every(v => sameCbor(v.binding, active[0].binding)), 'PIN_UNAVAILABLE');
		const states = active.flatMap(v => v.state ? [v.state] : []);
		const binding = active[0].binding;
		if (recovering && binding) this.attemptSnapshot = { binding, states, time: Date.now() };
		return { binding, order: this.preferredNodes(states), complete: active.length === nodes.length };
	}
	async recoveryOrder() {
		const states = await this.evalStates();
		this.requirePair(states);
		return this.preferredNodes(states);
	}
	// A fast correction can arrive before the first one-second cooldown ends.
	// Wait only for an explicit submission. Longer backoffs stay visible to the user.
	async waitForRetry(signal: AbortSignal) {
		const available = this.attemptSnapshot?.states.filter(s => !s.locked).map(s => s.nextAllowedAt).sort((a, b) => a - b);
		const delay = (available?.[1] ?? 0) - Date.now();
		if (delay > 0 && delay <= 1000) await beforeDeadline(new Promise(resolve => setTimeout(resolve, delay + 10)), signal);
		signal.throwIfAborted();
	}

	private requirePair(states: EvalState[]) {
		if (states.filter(s => s.locked).length >= 2) throw new Error('PIN_LOCKED');
		const unlocked = states.filter(s => !s.locked);
		if (unlocked.length < 2) throw new Error('PIN_UNAVAILABLE');
		if (unlocked.filter(s => s.nextAllowedAt <= Date.now()).length < 2) throw new Error('PIN_COOLDOWN');
	}
	private preferredNodes(states: EvalState[]) {
		const byNode = new Map(states.map(s => [s.node, s]));
		const now = Date.now();
		return [...nodes].sort((a, b) => {
			const sa = byNode.get(a);
			const sb = byNode.get(b);
			// Don't spend an evaluation round waiting for a node that just failed its status check.
			if (!sa || !sb) return Number(Boolean(sb)) - Number(Boolean(sa));
			const aReady = !sa.locked && sa.nextAllowedAt <= now ? 1 : 0;
			const bReady = !sb.locked && sb.nextAllowedAt <= now ? 1 : 0;
			return bReady - aReady || sb.remaining - sa.remaining || sa.nextAllowedAt - sb.nextAllowedAt || sa.latency - sb.latency;
		});
	}
	recoverWithPin(pin: string, meta: PinRegistration, order?: readonly NodeId[]) {
		return this.withRecoveredKey(pin, meta, order, async bk => bk);
	}
	async withRecoveredKey<T>(pin: string, meta: PinRegistration, order: readonly NodeId[] | undefined, use: (bk: Uint8Array) => Promise<T>, prepareRetry?: () => Promise<void>) {
		const cfg = this.config;
		const gen = meta.binding[3];
		const hash = hashStructure(slotBody(cfg, meta, gen));
		requireValid(meta.binding[0] === cfg.userId && sameCbor(hash, meta.binding[4]) && sameCbor(hashStructure(meta.commitments), meta.binding[6]));
		const bindingHash = hashStructure(meta.binding);
		const prior = this.attemptSnapshot;
		this.attemptSnapshot = undefined;
		const currentSnapshot = prior && Date.now() - prior.time < 30000 && sameCbor(prior.binding, meta.binding.slice(3)) ? prior : null;
		if (currentSnapshot) this.requirePair(currentSnapshot.states);
		const { blindFactor, blindedElement } = blindPin(pin);
		const requestId = id();
		// A stalled evaluation must leave time to use the spare. Retry an immediate
		// transport failure on the same node and request id within its original budget.
		const evalBudget = Math.min(cfg.timeoutMs ?? 1200, 1200);
		const confirmDeadline = () => AbortSignal.timeout(evalBudget);
		const ask = async (node: NodeId, fallback: AbortSignal) => {
			let limit: AbortSignal | undefined;
			for (let attempt = 0; attempt < 2; attempt++) {
				const channel = await this.channel(node, 'eval', limit ?? AbortSignal.timeout(cfg.timeoutMs ?? 2200));
				limit ??= AbortSignal.any([AbortSignal.timeout(evalBudget), fallback]);
				let reply: Cbor;
				try {
					reply = await channel.call('eval', [gen, requestId, blindedElement, bindingHash], limit);
				} catch (error) {
					channel.close();
					const msg = error instanceof Error ? error.message : '';
					// Retry once on dropped transport response using the same idempotent requestId.
					if (attempt === 0 && !limit.aborted && msg !== 'Vault operation rejected') continue;
					throw error;
				}
				if (reply === null) {
					channel.close();
					return null;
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
		const selected: NonNullable<Awaited<ReturnType<typeof ask>>>[] = [];
		let y: Uint8Array | undefined;
		let wrapping: Uint8Array | undefined;
		let resetAuthKeys: Uint8Array[] | undefined;
		try {
			const queue = order ? [...new Set([...order, ...nodes])] : await this.recoveryOrder();
			for (let round = 0; ; round++) {
				const deferred: NodeId[] = [];
				while (selected.length < 2 && queue.length >= 2 - selected.length) {
					const batch = queue.splice(0, 2 - selected.length);
					// Switch only the lagging request when one proof already verified
					// and the spare reported that it can serve this generation.
					const fallback = new AbortController();
					const spare = currentSnapshot?.states.find(s => s.node === queue[0] && !s.locked && s.nextAllowedAt <= Date.now());
					let verified = false;
					const timer = batch.length === 2 && spare ? setTimeout(() => {
						if (verified) fallback.abort();
					}, 850) : undefined;
					const results = await Promise.allSettled(batch.map(async node => {
						const result = await ask(node, fallback.signal);
						if (result) verified = true;
						return result;
					}));
					clearTimeout(timer);
					for (const [i, result] of results.entries()) {
						if (result.status !== 'fulfilled') continue;
						if (result.value) selected.push(result.value);
						else deferred.push(batch[i]);
					}
				}
				if (selected.length === 2 || round === 2 || !deferred.length) break;
				// A second device can briefly own a node's one outstanding challenge.
				// Retry only explicit no-share replies, with the same blinded request.
				const states = await Promise.allSettled(deferred.map(node => this.evalState(node, performance.now())));
				for (const state of states) {
					if (state.status === 'fulfilled' && !state.value.locked && state.value.nextAllowedAt <= Date.now()) queue.push(state.value.node);
				}
				if (queue.length < 2 - selected.length) break;
				await new Promise(resolve => setTimeout(resolve, round === 0 ? 320 : 850));
			}
			if (selected.length < 2) {
				await Promise.allSettled(selected.map(({ channel }) => channel.call('confirm', null, confirmDeadline())));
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
				// Ask the two charged nodes for their settled counters. The untouched node's
				// recent status is used only for the UI estimate, never for authorizing a guess.
				const spare = currentSnapshot?.states.find(s => !selected.some(r => r.node === s.node));
				const handshake = prepareRetry?.().catch(() => {});
				const settled = await Promise.allSettled(selected.map(async ({ channel, node }) => {
					const state = await channel.call('confirm', spare ? ['eval-state', 1] : null, confirmDeadline());
					return Array.isArray(state) ? this.evalState(node, performance.now(), state) : null;
				}));
				await handshake;
				const counters = settled.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : []);
				const states = spare && counters.length === 2 ? [...counters, spare] : await this.evalStates();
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
			// Once the slot authenticates, the device can register while the nodes reset their counters.
			// Wait for both operations. A lost acknowledgement must not discard an authenticated BK.
			const confirmations = Promise.allSettled(selected.map(async ({ channel, node, nonce }, i) => {
				const key = keys[i];
				const mac = computeVaultConfirmMac(key, cfg.origin, [cfg.userId, gen, node, requestId, nonce]);
				requireValid(await channel.call('confirm', [key, mac], confirmDeadline()) === true);
			}));
			try {
				return await use(bk);
			} finally {
				await confirmations;
			}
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
