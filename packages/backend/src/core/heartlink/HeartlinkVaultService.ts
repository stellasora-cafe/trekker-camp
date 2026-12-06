/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { hashStructure, hybridVerify, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import { HeartlinkDevice, HeartlinkIdentity, HeartlinkVaultBlob } from '@/models/_.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { check, lockUsers, integer, pair, tuple, unpack, zeroHash } from './protocol.js';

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
}

@Injectable()
export class HeartlinkVaultService {
	constructor(
		@Inject(DI.db) private db: DataSource,
		private keys: HeartlinkKeyService,
		private events: GlobalEventService,
	) {}

	public async get(userId: string, kind: string, objectId: string, revision: number) {
		const row = await this.db.manager.findOneBy(HeartlinkVaultBlob, { userId, kind, objectId, revision });
		check(row, 'denied');
		return row;
	}

	public async put(userId: string, input: BlobWrite) {
		const { kind, objectId, expectedHead, providerId, keyGen, deviceId, signature, blob, opId } = input;
		check(kind !== 'inbox-archive' && !opId.startsWith('archive-'));
		const fields = [userId, kind, objectId, expectedHead, providerId, keyGen, deviceId, blob, opId];
		const headHash = toBase64Url(hashStructure([fields, signature]));
		const result = await this.db.transaction(async tx => {
			await lockUsers(tx, [userId]);
			const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
			const device = await tx.findOneBy(HeartlinkDevice, { userId, deviceId });
			check(identity && device && identity.identityGen === device.identityGen && device.revokedAt === null && device.kind === 'full', 'denied');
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
		});
		this.events.publishMainStream(userId, 'heartlinkVaultUpdated', { objectId });
		return result;
	}
}
