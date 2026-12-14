/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	decodeCbor, encodeCbor, establishVaultServerSession, requireValid, respondVaultServerHello, resumeVaultSession, toBase64Url,
} from '@trekker-camp/heartlink-crypto';
import type { Cbor, VaultHandshakeState, VaultRecord, VaultSessionState } from '@trekker-camp/heartlink-crypto';
import { manifestHead } from './manifest.js';
import { binary, name, readBody, reply, route, tuple, vaultDecodeLimits } from './protocol.js';
import type { NodeConfig } from './protocol.js';
import { changeSlot, confirmPin, evaluatePin } from './slots.js';
import { StagedTransaction } from './store.js';
import type { VaultNodeStore } from './store.js';
import { parseHello, verifyVaultTicket } from './ticket.js';

export class VaultNodeEngine {
	constructor(private readonly cfg: NodeConfig, private readonly store: VaultNodeStore) {
		const budget = cfg.maxAttempts ?? 7;
		requireValid(Number.isSafeInteger(budget) && budget > 0 && budget <= 100);
	}
	async fetch(request: Request): Promise<Response> {
		const path = route(request.url);
		if (path?.node !== this.cfg.nodeId || path.action.startsWith('witness/')) return reply(null, 404);
		if (request.method !== 'POST') return reply(null, 405);
		try {
			const user = name(request.headers.get('x-heartlink-user'));
			const payload = await readBody(request);
			const result = await this.store.withUserTransaction(user, async tx => {
				const now = (this.cfg.now ?? Date.now)();
				if (path.action === 'hello') {
					const { op, ticket, hello } = parseHello(this.cfg, user, payload);
					await verifyVaultTicket(ticket, { origin: this.cfg.origin, userId: user, nodeId: path.node, op }, this.cfg.ticketKey, tx, this.cfg.now);
					const expires = now + 60000;
					const server = respondVaultServerHello(this.cfg.origin, hello, path.node, this.cfg.nodeSecret, expires);
					tx.put('session', toBase64Url(server.hello[0][4]), [op, expires, server.privateState, null], expires);
					return server.hello;
				}
				const [sid, kem, record] = tuple(payload, 3);
				const key = toBase64Url(binary(sid, 16));
				const saved = await tx.get('session', key);
				requireValid(saved);
				const [op, expires, state, challenge] = tuple(saved, 4);
				requireValid(typeof expires === 'number' && expires > now && op === path.action);
				const first = challenge === null;
				requireValid(first === (kem !== null));
				const session = first
					? establishVaultServerSession(this.cfg.origin, state as VaultHandshakeState, binary(kem))
					: resumeVaultSession(state as VaultSessionState);
				try {
					const plaintext = await session.decrypt(path.action, record as VaultRecord);
					let clear: Cbor = null;
					let response: Cbor;
					const operation = new StagedTransaction((bucket, row) => tx.get(bucket, row));
					try {
						clear = decodeCbor(plaintext, vaultDecodeLimits);
						switch (op) {
							case 'eval': response = await evaluatePin(this.cfg, operation, user, clear, now); break;
							case 'confirm': response = await confirmPin(this.cfg, operation, user, challenge, clear, now); break;
							case 'manifest-head': response = await manifestHead(this.cfg, operation, user, clear, now); break;
							default: response = await changeSlot(this.cfg, operation, user, path.action, clear, now);
						}
						for (const change of operation.writes.values()) {
							if (change.value === null) tx.delete(change.bucket, change.key);
							else tx.put(change.bucket, change.key, change.value, change.expiresAt ?? undefined);
						}
					} catch {
						// Consume the authenticated record even when its operation is rejected.
						response = new Map([['error', 'rejected']]);
					} finally {
						plaintext.fill(0);
					}
					const encrypted = await session.encrypt(path.action, encodeCbor(response));
					if (op === 'eval' && Array.isArray(response)) {
						const [gen, requestId] = tuple(clear, 4);
						tx.put('session', key, ['confirm', expires, session.suspend(), [gen, requestId]], expires);
					} else tx.delete('session', key);
					// The relay needs only the same signed receipt obtainable via status.
					// The client still authenticates the sealed reply on its own channel.
					if ((op === 'register' || op === 'replace') && Array.isArray(clear) && clear[6] === 'receipt' && Array.isArray(response)) {
						return [encrypted, response];
					}
					return encrypted;
				} finally {
					session.close();
				}
			});
			return reply(result);
		} catch {
			return reply(null, 400);
		}
	}
}
