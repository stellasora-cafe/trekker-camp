/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource, MoreThanOrEqual } from 'typeorm';
import type { EntityManager } from 'typeorm';
import type { Cbor, NodeId } from '@trekker-camp/heartlink-crypto';
import type { Operation } from '@trekker-camp/heartlink-vault';
import { encodeCbor, hashStructure, hybridVerify, sameCbor, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { createVaultBlindProxyHandler, prefix, readBody, ThresholdVaultClient } from '@trekker-camp/heartlink-vault';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import { HeartlinkDevice, HeartlinkIdentity, HeartlinkVaultBlob } from '@/models/_.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { binary, check, lockUsers, integer, pack, pair, tuple, unpack, zeroHash } from './protocol.js';

export interface BlobWrite {
	kind: string;
	objectId: string;
	expectedHead: string;
	deviceId: string;
	providerId: string;
	keyGen: number;
	blob: string;
	signature: string;
	opId: string;
	pinRelay?: string;
}

@Injectable()
export class HeartlinkVaultService {
	constructor(
		@Inject(DI.db) private db: DataSource,
		private keys: HeartlinkKeyService,
		private events: GlobalEventService,
	) {}

	private proxy() {
		const { HEARTLINK_VAULT_VPS_URL: vps, HEARTLINK_VAULT_CF_URL: cf, HEARTLINK_VAULT_VERCEL_URL: vercel } = process.env;
		check(vps && cf && vercel, 'pinUnavailable');
		return createVaultBlindProxyHandler({ vps, cf, vercel });
	}

	public async ticket(userId: string, op: Operation, nodeId: NodeId, clientHello?: string) {
		const ticket = this.keys.signVaultTicket(userId, op, nodeId);
		if (clientHello === undefined) return { ticket };

		const client = tuple(unpack(clientHello), 5);
		check(client[0] === userId && client[1] === nodeId && op !== 'confirm');
		binary(client[2], 32);
		check(typeof client[3] === 'string' && typeof client[4] === 'string');
		// Only public handshake data travels with the ticket. The browser checks
		// the signed response and derives the channel keys locally.
		const response = await this.proxy()(new Request(new URL(prefix + nodeId + '/hello', this.keys.origin), {
			method: 'POST', headers: { 'content-type': 'application/cbor', 'x-heartlink-user': userId },
			body: encodeCbor([op, unpack(ticket), client]), signal: AbortSignal.timeout(2000),
		}));
		check(response.ok, 'pinUnavailable');
		const hello = await readBody(response).catch(() => null);
		check(hello, 'pinUnavailable');
		return { ticket, hello: pack(hello) };
	}

	public async get(userId: string, kind: string, objectId: string, revision: number, includePinUpdates = false) {
		if (includePinUpdates && kind === 'pin-slot') {
			// Fetch a bounded page of signed successors without an extra round trip per password change.
			const [row, ...rest] = await this.db.manager.find(HeartlinkVaultBlob, {
				where: { userId, kind, objectId, revision: MoreThanOrEqual(revision) }, order: { revision: 'ASC' }, take: 9,
			});
			check(row?.revision === revision, 'denied');
			return Object.assign(row, { updates: rest.slice(0, 7), more: rest.length > 7 });
		}
		const row = await this.db.manager.findOneBy(HeartlinkVaultBlob, { userId, kind, objectId, revision });
		check(row, 'denied');
		return row;
	}

	private registrationRelay(userId: string, providerId: string, profileId: Cbor, slot: string, publicKeys: Cbor, sealed: Cbor) {
		check(typeof profileId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(profileId));
		const [binding, slotId, commitments, wrapped] = tuple(unpack(slot), 4);
		const fields = tuple(binding, 7);
		check(fields[0] === userId && integer(fields[3]) === integer(fields[2]) + 1 &&
			sameCbor(fields[4], hashStructure([userId, slotId, fields[3], providerId, profileId, commitments, wrapped])) &&
			sameCbor(fields[6], hashStructure(commitments)));
		const keys = tuple(publicKeys, 3).map(raw => {
			const key = pair(raw);
			binary(key[0], 32);
			binary(key[1], 1952);
			return key;
		});
		const records = tuple(sealed, 3);
		for (const record of records) {
			const [session, kem, ciphertext] = tuple(record, 3);
			binary(session, 16);
			binary(kem);
			check(Array.isArray(ciphertext));
		}
		const proxy = this.proxy();
		const relay = new ThresholdVaultClient({
			userId, providerId, profileId, origin: this.keys.origin, timeoutMs: 8000,
			// These public keys are hints for the relay only. Nodes and client each
			// require all three receipts against their own pinned keys.
			nodeKeys: { vps: keys[0], cf: keys[1], vercel: keys[2] },
			ticket: async (node, action) => unpack(this.keys.signVaultTicket(userId, action, node)),
			transport: async input => proxy(new Request(input)),
		});
		return {
			fields,
			activate: async () => {
				const result = await relay.relayRegistration(binding, records).catch(() => undefined);
				check(result !== undefined, 'pinUnavailable');
				return result;
			},
		};
	}

	// Validate all public bindings before creating the identity. Only the three
	// designated nodes can open their respective one-use registration records.
	public initialRegistration(userId: string, opId: string, deviceCert: string, encoded: string) {
		const [providerId, profileId, deviceId, root, rootSig, slot, slotSig, publicKeys, sealed] = tuple(unpack(encoded), 9);
		check(typeof providerId === 'string' && typeof deviceId === 'string' &&
			[providerId, deviceId].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id)) && opId.length <= 120);
		check(typeof root === 'string' && typeof slot === 'string' && typeof rootSig === 'string' && typeof slotSig === 'string');
		const [certificate] = tuple(unpack(deviceCert), 2);
		const [owner, gen, device] = tuple(certificate, 9);
		const generation = integer(gen);
		check(owner === userId && generation > 0 && device === deviceId);
		const { fields, activate } = this.registrationRelay(userId, providerId, profileId, slot, publicKeys, sealed);
		check((generation > 1 || fields[2] === 0) && sameCbor(fields[5], hashStructure(unpack(root))));
		let heads: [string, string] | undefined;
		return {
			// No network calls inside the identity transaction. Both signed blobs
			// must commit with the new identity before any node can authorize it.
			save: async (tx: EntityManager) => {
				if (generation > 1) {
					const previous = await tx.findOne(HeartlinkVaultBlob, {
						where: { userId, kind: 'pin-slot', objectId: String(generation - 1) }, order: { revision: 'DESC' },
					});
					const prior = previous ? tuple(unpack(previous.ciphertext), 4)[0] : undefined;
					if (fields[2] === 0) check(!previous || prior === 'recovery-code', 'conflict');
					else check(Array.isArray(prior) && prior[3] === fields[2], 'conflict');
				}
				const initial = { objectId: String(generation), expectedHead: toBase64Url(zeroHash), providerId, deviceId };
				const rootRow = await this.write(tx, userId, { ...initial, kind: 'root', keyGen: generation, opId: 'root-' + opId, blob: root, signature: rootSig });
				const slotRow = await this.write(tx, userId, { ...initial, kind: 'pin-slot', keyGen: 1, opId: 'slot-' + opId, blob: slot, signature: slotSig });
				heads = [rootRow.headHash, slotRow.headHash];
			},
			activate: async () => {
				check(heads);
				this.events.publishMainStream(userId, 'heartlinkVaultUpdated', { objectId: String(generation) });
				return pack([...heads, await activate()]);
			},
		};
	}

	private rotationRelay(userId: string, input: BlobWrite, encoded: string) {
		check(input.kind === 'pin-slot' && input.keyGen > 1 && input.expectedHead !== toBase64Url(zeroHash));
		const [profileId, publicKeys, records] = tuple(unpack(encoded), 3);
		return this.registrationRelay(userId, input.providerId, profileId, input.blob, publicKeys, records);
	}

	public async put(userId: string, input: BlobWrite) {
		const relay = input.pinRelay === undefined ? undefined : this.rotationRelay(userId, input, input.pinRelay);
		const result = await this.db.transaction(async tx => {
			await lockUsers(tx, [userId]);
			const row = await this.write(tx, userId, input);
			if (relay) {
				check(row.revision === input.keyGen, 'conflict');
				const previous = await tx.findOneBy(HeartlinkVaultBlob, {
					userId, kind: 'pin-slot', objectId: input.objectId, revision: row.revision - 1,
				});
				check(previous && previous.headHash === input.expectedHead && previous.providerId === input.providerId, 'conflict');
				const prior = tuple(tuple(unpack(previous.ciphertext), 4)[0], 7);
				check(prior[3] === relay.fields[2] && sameCbor(prior[5], relay.fields[5]), 'conflict');
			}
			return row;
		});
		this.events.publishMainStream(userId, 'heartlinkVaultUpdated', { objectId: input.objectId });
		// A lost response can be resumed from the signed backup and local journal.
		// Do not activate the replacement on any node before the backup commits.
		return relay ? { ...result, pinReceipts: pack(await relay.activate()) } : result;
	}

	private async write(tx: EntityManager, userId: string, input: BlobWrite) {
		const { kind, objectId, expectedHead, providerId, keyGen, deviceId, signature, blob, opId } = input;
		check(kind !== 'inbox-archive' && !opId.startsWith('archive-'));
		const fields = [userId, kind, objectId, expectedHead, providerId, keyGen, deviceId, blob, opId];
		const headHash = toBase64Url(hashStructure([fields, signature]));
		const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
		const device = await tx.findOneBy(HeartlinkDevice, { userId, deviceId });
		check(identity && device && identity.identityGen === device.identityGen && device.revokedAt === null && device.kind === 'full', 'denied');
		if (input.pinRelay !== undefined) check(objectId === String(identity.identityGen), 'conflict');
		const [body] = tuple(unpack(device.ownerCert), 2);
		const cert = tuple(body, 9);
		check(integer(cert[6]) <= Date.now() && Date.now() < integer(cert[7]), 'denied');
		check(hybridVerify(this.keys.origin, 'vault-blob', fields, pair(unpack(signature)), pair(unpack(device.signPk))));
		const replay = await tx.findOneBy(HeartlinkVaultBlob, { userId, opId });
		if (replay) {
			check(replay.headHash === headHash, 'conflict');
			return replay;
		}
		const latest = await tx.findOne(HeartlinkVaultBlob, { where: { userId, kind, objectId }, order: { revision: 'DESC' } });
		check(expectedHead === (latest?.headHash ?? toBase64Url(zeroHash)), 'conflict');
		const usage = await tx.createQueryBuilder(HeartlinkVaultBlob, 'b')
			.select('COUNT(*)', 'count')
			.addSelect('COALESCE(SUM(LENGTH(b.ciphertext)), 0)', 'bytes')
			.where('b.userId = :userId', { userId })
			.getRawOne<{ count: string; bytes: string }>();
		check(Number(usage?.count ?? 0) < 200 && Number(usage?.bytes ?? 0) + blob.length <= 16 * 1024 * 1024, 'denied');
		const row = tx.create(HeartlinkVaultBlob, { userId, kind, objectId, revision: (latest?.revision ?? 0) + 1, providerId, keyGen,
			prevHash: expectedHead, ciphertext: blob, writerSig: signature, opId, headHash });
		await tx.insert(HeartlinkVaultBlob, row);
		return row;
	}
}
