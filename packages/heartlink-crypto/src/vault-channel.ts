/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { open, seal } from './aead.js';
import { bytes, requireValid, sameCbor, uint } from './cbor.js';
import { hashStructure, hkdfSha256, randomBytes } from './domain.js';
import { hybridSign, hybridVerify, xwingDecapsulate, xwingEncapsulate, xwingKeyGen } from './pqc.js';
import type { Sealed } from './aead.js';
import type { Uint } from './cbor.js';
import type { HybridPair } from './pqc.js';
import type { NodeId } from './toprf.js';

type ClientHello = readonly [string, NodeId, Uint8Array, string, string];
type HelloBody = readonly [string, NodeId, Uint8Array, Uint8Array, Uint8Array, Uint8Array, number, string, string];
export type ServerHello = readonly [HelloBody, HybridPair];
type Direction = 'c2s' | 's2c';
export type VaultRecord = readonly [Uint, Sealed];

const clients = new WeakMap<ClientHello, ClientHello>();
export type VaultHandshakeState = [string, ServerHello, Uint8Array | null];
export type VaultSessionState = readonly [string, HelloBody, Direction, Uint8Array, Uint8Array, Uint, Uint];

export function createVaultClientHello(userId: string, nodeId: NodeId, providerId: string, profileId: string): ClientHello {
	requireValid(['vps', 'cf', 'vercel'].includes(nodeId));
	const hello: ClientHello = [userId, nodeId, randomBytes(32), providerId, profileId];
	clients.set(hello, structuredClone(hello));
	return hello;
}

export function respondVaultServerHello(origin: string, client: ClientHello, nodeId: NodeId, rootSecret: HybridPair, expiresAt: number) {
	requireValid(client.length === 5 && client[1] === nodeId && Number.isSafeInteger(expiresAt) && expiresAt > Date.now());
	bytes(client[2], 32);
	const pair = xwingKeyGen();
	const body: HelloBody = [client[0], nodeId, client[2].slice(), randomBytes(32), randomBytes(16), pair.publicKey, expiresAt, client[3], client[4]];
	const hello: ServerHello = [body, hybridSign(origin, 'vault-hello', body, rootSecret)];
	const privateState: VaultHandshakeState = [origin, structuredClone(hello), pair.secretKey];
	return { hello, privateState };
}

class Session {
	private readonly keys: Record<Direction, Uint8Array>;
	private sent = 0n;
	private received = 0n;
	private sending = false;
	private receiving = false;
	private closed = false;
	private readonly body: HelloBody;
	private readonly origin: string;
	private readonly outbound: Direction;
	constructor(state: VaultSessionState) {
		const [origin, body, outbound, c2s, s2c, sent, received] = state;
		requireValid(state.length === 7 && (outbound === 'c2s' || outbound === 's2c') && body[6] > Date.now());
		bytes(c2s, 32);
		bytes(s2c, 32);
		uint(sent);
		uint(received);
		this.origin = origin;
		this.body = structuredClone(body);
		this.outbound = outbound;
		this.keys = { c2s: Uint8Array.from(c2s), s2c: Uint8Array.from(s2c) };
		this.sent = BigInt(sent);
		this.received = BigInt(received);
	}

	// Move an idle session into the caller's private, one-use transactional state.
	suspend(): VaultSessionState {
		requireValid(!this.closed && !this.sending && !this.receiving);
		const state: VaultSessionState = [this.origin, this.body, this.outbound, this.keys.c2s.slice(), this.keys.s2c.slice(), this.sent, this.received];
		this.close();
		return state;
	}

	close() {
		this.closed = true;
		this.keys.c2s.fill(0);
		this.keys.s2c.fill(0);
	}

	private context(direction: Direction, n: bigint, operation: string) {
		requireValid(!this.closed && this.body[6] > Date.now() && operation.length > 0);
		uint(n);
		return [this.body[1], this.body[4], direction, n, operation, this.body[0]];
	}

	async encrypt(operation: string, data: Uint8Array): Promise<VaultRecord> {
		requireValid(!this.sending);
		this.sending = true;
		try {
			const number = this.sent;
			const sealed = await seal(this.keys[this.outbound], this.origin, this.context(this.outbound, number, operation), data);
			this.sent++;
			return [number, sealed];
		} finally {
			this.sending = false;
		}
	}

	async decrypt(operation: string, record: VaultRecord) {
		requireValid(!this.receiving && record.length === 2);
		uint(record[0]);
		requireValid(BigInt(record[0]) === this.received);
		this.receiving = true;
		try {
			const dir = this.outbound === 's2c' ? 'c2s' : 's2c';
			const clear = await open(this.keys[dir], this.origin, this.context(dir, this.received, operation), record[1]);
			this.received++;
			return clear;
		} finally {
			this.receiving = false;
		}
	}
}

export type VaultSession = Session;

export function resumeVaultSession(state: VaultSessionState) {
	return new Session(state);
}

function sessionKeys(origin: string, hello: ServerHello, ciphertext: Uint8Array, ss: Uint8Array, direction: Direction) {
	const transcript = hashStructure([hello[0], hello[1], ciphertext]);
	try {
		const c2s = hkdfSha256(ss, origin, 'vault-c2s', transcript);
		const s2c = hkdfSha256(ss, origin, 'vault-s2c', transcript);
		try {
			return new Session([origin, hello[0], direction, c2s, s2c, 0, 0]);
		} finally {
			c2s.fill(0);
			s2c.fill(0);
		}
	} finally {
		ss.fill(0);
	}
}

export function establishVaultClientSession(origin: string, client: ClientHello, hello: ServerHello, pinnedNodeKey: HybridPair) {
	const expected = clients.get(client);
	requireValid(expected && hello.length === 2);
	const [body, sig] = hello;
	requireValid(body.length === 9 && body[6] > Date.now() && Number.isSafeInteger(body[6]));
	requireValid(sameCbor(expected, [body[0], body[1], body[2], body[7], body[8]]));
	bytes(body[3], 32);
	bytes(body[4], 16);
	requireValid(hybridVerify(origin, 'vault-hello', body, sig, pinnedNodeKey));
	const { ciphertext, sharedSecret } = xwingEncapsulate(body[5]);
	clients.delete(client);
	return { ciphertext, session: sessionKeys(origin, hello, ciphertext, sharedSecret, 'c2s') };
}

export function establishVaultServerSession(origin: string, state: VaultHandshakeState, ciphertext: Uint8Array) {
	const [site, hello, secret] = state;
	requireValid(site === origin && secret && hello[0][6] > Date.now());
	state[2] = null;
	try {
		return sessionKeys(origin, hello, ciphertext, xwingDecapsulate(secret, ciphertext), 's2c');
	} finally {
		secret.fill(0);
	}
}

export function encryptVaultRecord(session: VaultSession, operation: string, data: Uint8Array) {
	return session.encrypt(operation, data);
}

export function decryptVaultRecord(session: VaultSession, operation: string, record: VaultRecord) {
	return session.decrypt(operation, record);
}
