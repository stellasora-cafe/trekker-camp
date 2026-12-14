/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { DataSource, IsNull, LessThan } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { fromBase64Url, hashStructure, hybridVerify, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { DI } from '@/di-symbols.js';
import { HeartlinkAgentDelegation, HeartlinkConversation, HeartlinkDevice, HeartlinkIdentity, HeartlinkKtLog, HeartlinkVaultBlob, MiChatRoom, MiChatRoomMembership, MiUserProfile } from '@/models/_.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { UserAuthService } from '@/core/UserAuthService.js';
import { binary, check, integer, lockUsers, pack, pair, tuple, unpack, zeroHash } from './protocol.js';
import { freezeDelegation } from './agent-cutoff.js';
import { appendDirectoryEvent } from './directory-log.js';
import { HeartlinkKtService } from './HeartlinkKtService.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';

export interface DirectoryChange {
	expectedDirectoryRev: number;
	expectedSecurityRev: number;
	opId: string;
	directorySignature: string;
}

type Mutation =
	| { kind: 'register'; opaqueAccountId: string; ik: string; inboxBundle: string; inboxArchive: string; archiveSignature: string; deviceCert: string; proofOfPossession: string; reset: boolean }
	| { kind: 'rotate-inbox'; inboxBundle: string; inboxArchive: string; archiveSignature: string }
	| { kind: 'register-device'; deviceCert: string; proofOfPossession: string }
	| { kind: 'revoke-device'; deviceId: string; signedRevocation: string };

@Injectable()
export class HeartlinkIdentityService {
	constructor(
		@Inject(DI.db) private db: DataSource,
		private keys: HeartlinkKeyService,
		private events: GlobalEventService,
		private auth: UserAuthService,
		private kt: HeartlinkKtService = new HeartlinkKtService(db, keys),
	) {}

	public async reauthenticate(userId: string, password: string, token?: string) {
		const profile = await this.db.manager.findOneByOrFail(MiUserProfile, { userId });
		check(profile.password && await bcrypt.compare(password, profile.password), 'denied');
		if (profile.twoFactorEnabled) {
			check(token, 'denied');
			try {
				await this.auth.twoFactorAuthenticate(profile, token);
			} catch (error) {
				if (error instanceof Error && error.message === 'authentication failed') check(false, 'denied');
				throw error;
			}
		}
	}

	private async activateInbox(tx: EntityManager, identity: HeartlinkIdentity, encoded: string, archive: string, archiveSignature: string, opId: string) {
		const bundle = tuple(unpack(encoded), 8);
		const [owner, gen, inboxGen, kem, start, end, suite, signature] = bundle;
		const now = Date.now();
		check(owner === identity.userId && gen === identity.identityGen && inboxGen === identity.inboxGen + 1 && suite === 1);
		binary(kem, 1216);
		check(integer(start) <= now && integer(end) > now && integer(end) - integer(start) <= 30 * 86400000);
		check(hybridVerify(this.keys.origin, 'inbox', bundle.slice(0, 7), pair(signature), pair(unpack(identity.ik))));
		const sealed = tuple(unpack(archive), 3);
		binary(sealed[0], 16);
		binary(sealed[1], 32);
		check(binary(sealed[2]).length >= 48);
		check(hybridVerify(this.keys.origin, 'inbox-archive', [owner, gen, inboxGen, hashStructure(bundle), hashStructure(sealed)],
			pair(unpack(archiveSignature)), pair(unpack(identity.ik))));
		await tx.insert(HeartlinkVaultBlob, { userId: identity.userId, kind: 'inbox-archive', objectId: String(gen) + '-' + String(inboxGen), revision: 1,
			providerId: 'account', keyGen: integer(inboxGen), prevHash: toBase64Url(zeroHash), ciphertext: archive, writerSig: archiveSignature,
			opId: 'archive-' + opId, headHash: toBase64Url(hashStructure([sealed, unpack(archiveSignature)])) });
		identity.inboxBundle = encoded;
		identity.inboxGen++;
	}

	private async addDevice(tx: EntityManager, identity: HeartlinkIdentity, cert: string, proof: string, opId: string) {
		const [body, sig] = tuple(unpack(cert), 2);
		const [userId, gen, deviceId, kind, signing, kem, start, end, serial] = tuple(body, 9);
		check(userId === identity.userId && gen === identity.identityGen && typeof deviceId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(deviceId) && kind === 'full');
		check(integer(start) <= Date.now() && integer(end) > Date.now() && integer(serial) > 0);
		const signingKey = pair(signing);
		binary(signingKey[0], 32);
		binary(signingKey[1], 1952);
		binary(kem, 1216);
		check(hybridVerify(this.keys.origin, 'device', body, pair(sig), pair(unpack(identity.ik))));
		check(hybridVerify(this.keys.origin, 'device-possession', [userId, gen, deviceId, opId, hashStructure(unpack(cert))], pair(unpack(proof)), signingKey));
		check(!await tx.existsBy(HeartlinkDevice, { deviceId }) && !await tx.existsBy(HeartlinkAgentDelegation, { agentDeviceId: deviceId }), 'conflict');
		await tx.insert(HeartlinkDevice, { deviceId, userId, identityGen: identity.identityGen, signPk: pack(signing), kemPk: toBase64Url(binary(kem, 1216)),
			ownerCert: cert, kind, createdAt: new Date(), revokedAt: null });
	}

	public async change(userId: string, request: DirectoryChange, mutation: Mutation, saveInitialVault?: (tx: EntityManager) => Promise<void>) {
		const { expectedDirectoryRev, expectedSecurityRev, opId } = request;
		const binding = pack([userId, expectedDirectoryRev, expectedSecurityRev, opId, Object.entries(mutation).sort()]);
		const result = await this.db.transaction(async tx => {
			await lockUsers(tx, [userId]);
			const replay = await tx.findOneBy(HeartlinkKtLog, { userId, opId });
			if (replay) {
				check(replay.requestHash === toBase64Url(hashStructure(binding)), 'conflict');
				if (mutation.kind === 'register') {
					const [certificate] = tuple(unpack(mutation.deviceCert), 2);
					const [, generation, deviceId] = tuple(certificate, 9);
					check(typeof deviceId === 'string' && await tx.existsBy(HeartlinkDevice, {
						userId, identityGen: integer(generation), deviceId, revokedAt: IsNull(),
					}), 'conflict');
				}
				await saveInitialVault?.(tx);
				return { directoryRev: replay.directoryRev, securityRev: replay.securityRev, ktRef: replay.leafIndex };
			}
			let identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
			check((identity?.directoryRev ?? 0) === expectedDirectoryRev && (identity?.securityRev ?? 0) === expectedSecurityRev, 'conflict');
			const previousHash = identity ? (await tx.findOneByOrFail(HeartlinkKtLog, { leafIndex: identity.ktRef })).entryHash : toBase64Url(zeroHash);
			if ((mutation.kind === 'register' && mutation.reset) || mutation.kind === 'revoke-device' || mutation.kind === 'rotate-inbox') {
				const delegated = await tx.find(HeartlinkAgentDelegation, { where: { userId, revokedAt: IsNull() }, order: { delegationId: 'ASC' }, lock: { mode: 'pessimistic_write' } });
				for (const grant of delegated) await freezeDelegation(tx, grant, true);
			}
			if (mutation.kind === 'register') {
				check(mutation.reset === Boolean(identity), 'conflict');
				binary(fromBase64Url(mutation.opaqueAccountId), 32);
				check(!identity || identity.opaqueAccountId === mutation.opaqueAccountId);
				const publicKey = pair(unpack(mutation.ik));
				binary(publicKey[0], 32);
				binary(publicKey[1], 1952);
				if (identity) {
					await tx.update(HeartlinkIdentity, { userId, identityGen: identity.identityGen }, { status: 'reset' });
					await tx.update(HeartlinkDevice, { userId, revokedAt: IsNull() }, { revokedAt: new Date() });
				}
				identity = tx.create(HeartlinkIdentity, { userId, identityGen: (identity?.identityGen ?? 0) + 1, inboxGen: 0,
					opaqueAccountId: mutation.opaqueAccountId, ik: mutation.ik, directoryRev: expectedDirectoryRev, securityRev: expectedSecurityRev, status: 'active' });
			}
			check(identity, 'upgrade');
			if ('inboxBundle' in mutation) await this.activateInbox(tx, identity, mutation.inboxBundle, mutation.inboxArchive, mutation.archiveSignature, opId);
			if ('deviceCert' in mutation) await this.addDevice(tx, identity, mutation.deviceCert, mutation.proofOfPossession, opId);
			if (mutation.kind === 'revoke-device') {
				const device = await tx.findOneBy(HeartlinkDevice, { userId, identityGen: identity.identityGen, deviceId: mutation.deviceId, revokedAt: IsNull() });
				check(device && hybridVerify(this.keys.origin, 'device-revoke', [userId, identity.identityGen, device.deviceId, expectedSecurityRev, opId],
					pair(unpack(mutation.signedRevocation)), pair(unpack(identity.ik))));
				await tx.update(HeartlinkDevice, { deviceId: device.deviceId }, { revokedAt: new Date() });
			}
			identity.directoryRev++;
			if (mutation.kind !== 'register-device') {
				identity.securityRev++;
				const owned = tx.createQueryBuilder(MiChatRoom, 'room').select('room.id').where('room.ownerId = :userId');
				const joined = tx.createQueryBuilder(MiChatRoomMembership, 'member').select('member.roomId').where('member.userId = :userId');
				await tx.createQueryBuilder().update(HeartlinkConversation)
					.set({ pendingRekey: true, accessRev: () => '"accessRev" + 1' })
					.where(`"userA" = :userId OR "userB" = :userId OR "roomId" IN (${owned.getQuery()} UNION ${joined.getQuery()})`, { userId }).execute();
			}
			const eventKind = mutation.kind === 'register' ? (mutation.reset ? 'reset' : 'register') :
				mutation.kind === 'register-device' ? 'add-full-device' : mutation.kind === 'rotate-inbox' ? 'inbox' : 'revoke-device';
			await appendDirectoryEvent(tx, this.keys, identity, previousHash, eventKind, binding, opId, request.directorySignature,
				mutation.kind === 'register-device' ? mutation.deviceCert : undefined);
			await tx.save(identity);
			await saveInitialVault?.(tx);
			return { directoryRev: identity.directoryRev, securityRev: identity.securityRev, ktRef: identity.ktRef };
		});
		const conversations = await this.db.manager.find(HeartlinkConversation, { where: [{ userA: userId }, { userB: userId }],
			select: { userA: true, userB: true } });
		const recipients = new Set([userId]);
		for (const { userA, userB } of conversations) {
			if (userA) recipients.add(userA);
			if (userB) recipients.add(userB);
		}
		for (const recipient of recipients) this.events.publishMainStream(recipient, 'heartlinkSecurityChanged', { userId });
		return result;
	}

	private async deviceRows(tx: EntityManager, userId: string, identityGen: number) {
		const devices = await tx.findBy(HeartlinkDevice, { userId, identityGen });
		return devices.map(({ deviceId, kind, ownerCert, revokedAt }) => ({ deviceId, kind, ownerCert, revokedAt: revokedAt?.toISOString() ?? null }));
	}

	public async listOwnDevices(userId: string) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
			check(identity, 'upgrade');
			return this.deviceRows(tx, userId, identity.identityGen);
		});
	}

	public async directory(userId: string, afterRevision = 0, viewer = userId, convId?: string, oldSize?: number, signerId?: string) {
		const { result, evidence } = await this.kt.witnessed(() => this.db.transaction('REPEATABLE READ', async tx => {
			const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
			check(identity, 'upgrade');
			const devices = await this.deviceRows(tx, userId, identity.identityGen);
			// Old messages retain the original device signature across an identity reset.
			// Never include its certificate in the current device set.
			const previousSigner = signerId && !devices.some(d => d.deviceId === signerId) ? await tx.findOne(HeartlinkDevice, {
				select: { ownerCert: true }, where: { userId, deviceId: signerId, identityGen: LessThan(identity.identityGen) },
			}) : null;
			const history = await tx.getRepository(HeartlinkKtLog).createQueryBuilder('log')
				.where('log.userId = :userId AND log.directoryRev > :afterRevision', { userId, afterRevision })
				.orderBy('log.directoryRev', 'ASC').take(100).getMany();
			const kt = await this.kt.proof(tx, identity, viewer, convId, oldSize);
			const genesis = await tx.findOneByOrFail(HeartlinkKtLog, { userId, directoryRev: 1 });
			const bundle = tuple(unpack(identity.inboxBundle), 8);
			return { identity, activeInboxBundle: integer(bundle[4]) <= Date.now() && Date.now() < integer(bundle[5]) ? identity.inboxBundle : null,
				kt, signedHead: kt.signedHead, genesis: genesis.event, devices, ...(previousSigner && { previousSignerCert: previousSigner.ownerCert }),
				history: history.map(({ event, actorSig, leafIndex, leafHash, snapshot }) => ({ event, actorSig, leafIndex, leafHash, snapshot })), siteKeys: this.keys.publicKeys() };
		}));
		return { ...result, kt: { ...result.kt, ...evidence } };
	}
}
