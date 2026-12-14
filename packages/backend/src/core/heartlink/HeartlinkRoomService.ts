/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource, IsNull, MoreThan } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { buildInclusionProof, computeRoomConvId, fromBase64Url, hashStructure, hybridVerify, sameCbor, sha384, T, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import { DI } from '@/di-symbols.js';
import { HeartlinkBlob, HeartlinkConversation, HeartlinkConversationEpoch, HeartlinkDevice, HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkRoomControl, HeartlinkSyncSlot, MiChatMessage, MiChatRoom, MiChatRoomInvitation, MiChatRoomMembership } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { ChatService, MAX_ROOM_MEMBERS } from '@/core/ChatService.js';
import { RoleService } from '@/core/RoleService.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { activeDevice, appendSyncSlots, commitEpoch, epochRequestHash, roomContext } from './epochs.js';
import type { CommitInput, RoomContext } from './epochs.js';
import { binary, check, integer, lockUsers, pack, pair, tuple, unpack } from './protocol.js';

type Genesis = { roomId: string; initialCommit: CommitInput; metadataCiphertext: string; metadataRecord: string; historyVisibleToNewMembers?: boolean };
type Change = { roomId: string; record: string };
type Invite = { roomId: string; userId: string; record?: string; previewEnvelope?: string };

function verifyRecord(origin: string, ctx: RoomContext, actor: string, label: string, record: string, body: Cbor) {
	const [signed, signer, signature] = tuple(unpack(record), 3);
	const device = activeDevice(ctx, actor, signer);
	check(sameCbor(signed, body) && hybridVerify(origin, label, body, pair(signature), pair(unpack(device.signPk))), 'denied');
	return device;
}

function validBundle(identity: HeartlinkIdentity) {
	const bundle = tuple(unpack(identity.inboxBundle), 8);
	check(integer(bundle[4]) <= Date.now() && integer(bundle[5]) > Date.now(), 'rekey');
	return bundle;
}

function metadata(origin: string, ctx: RoomContext, actor: string, cipher: string, record: string, rev: number, epoch: number) {
	const sealed = tuple(unpack(cipher), 3);
	binary(sealed[0], 16);
	binary(sealed[1], 32);
	check(binary(sealed[2]).length >= 16);
	verifyRecord(origin, ctx, actor, 'room-meta', record, [ctx.room.id, rev, epoch, hashStructure(sealed)]);
}

@Injectable()
export class HeartlinkRoomService {
	constructor(@Inject(DI.db) private db: DataSource, private keys: HeartlinkKeyService, private ids: IdService,
		private chat: ChatService, private events: GlobalEventService, private roles: RoleService) {}

	public async reserve(actor: string) {
		await this.chat.checkChatAvailability(actor, 'write');
		const roomId = this.ids.gen();
		const expiresAt = Date.now() + 300000;
		return { roomId, expiresAt, reservation: this.keys.pageCursor(['room-reserve', actor, roomId], String(expiresAt)) };
	}

	private async mutate<T>(actor: string, roomId: string, others: string[], fn: (tx: EntityManager, ctx: RoomContext) => Promise<T>, notify = false) {
		await this.chat.checkChatAvailability(actor, 'write');
		const outcome = await this.db.transaction(async tx => {
			const ctx = await roomContext(tx, this.keys.origin, roomId, [actor, ...others]);
			return { result: await fn(tx, ctx), ctx };
		});
		if (notify) this.events.publishChatRoomStream(roomId, 'accessChanged', null);
		if (notify) for (const userId of new Set([...outcome.ctx.users, ...others, actor])) {
			this.events.publishMainStream(userId, 'heartlinkEpochCommitted', { convId: outcome.ctx.convId });
		}
		return outcome.result;
	}

	public async create(actor: string, input: Genesis & { reservation: string }) {
		await this.chat.checkChatAvailability(actor, 'write');
		const { roomId, initialCommit, metadataCiphertext, metadataRecord } = input;
		const policy = input.historyVisibleToNewMembers ?? true;
		const expires = Number(this.keys.readCursor(['room-reserve', actor, roomId], input.reservation));
		return this.db.transaction(async tx => {
			await lockUsers(tx, [actor]);
			const existing = await tx.findOneBy(MiChatRoom, { id: roomId });
			if (existing) {
				const convId = toBase64Url(computeRoomConvId(this.keys.origin, roomId));
				const epoch = await tx.findOneBy(HeartlinkConversationEpoch, { convId, epoch: 1, actorId: actor, opId: initialCommit.opId });
				check(!existing.terminatedAt && existing.ownerId === actor && epoch?.requestHash === epochRequestHash(actor, initialCommit) &&
					sameCbor(tuple(unpack(epoch.membershipAuth), 4)[3], [roomId, policy, unpack(metadataRecord)]), 'conflict');
				check(sameCbor(tuple(tuple(unpack(metadataRecord), 3)[0], 4)[3], hashStructure(unpack(metadataCiphertext))), 'conflict');
				return existing;
			}
			check(expires > Date.now(), 'denied');
			await tx.insert(MiChatRoom, { id: roomId, ownerId: actor, name: '', description: '', protocolVersion: 1, metaRev: 1,
				metadataCiphertext, metadataRecord, rosterRev: 1, historyVisibleToNewMembers: policy });
			const ctx = await roomContext(tx, this.keys.origin, roomId);
			metadata(this.keys.origin, ctx, actor, metadataCiphertext, metadataRecord, 1, 1);
			const authorization = [roomId, policy, unpack(metadataRecord)];
			await commitEpoch(tx, this.keys, ctx, actor, initialCommit, this.ids.gen(), { context: ctx, reason: 'genesis', authorization });
			return tx.findOneByOrFail(MiChatRoom, { id: roomId });
		});
	}

	public async upgrade(actor: string, input: Genesis) {
		await this.chat.checkChatAvailability(actor, 'write');
		const room = await this.db.transaction(async tx => {
			const members = await tx.findBy(MiChatRoomMembership, { roomId: input.roomId });
			await lockUsers(tx, [actor, ...members.map(m => m.userId)]);
			const current = await tx.findOne(MiChatRoom, { where: { id: input.roomId }, lock: { mode: 'pessimistic_write' } });
			check(current && current.ownerId === actor && !current.terminatedAt, 'denied');
			const roster = await tx.findBy(MiChatRoomMembership, { roomId: current.id });
			check(current.protocolVersion === 0 && roster.length === members.length && roster.every(m => members.some(old => old.id === m.id)), 'conflict');
			await tx.update(MiChatRoom, current.id, { protocolVersion: 1, rosterRev: 1, metaRev: 1, name: '', description: '',
				historyVisibleToNewMembers: input.historyVisibleToNewMembers ?? true, metadataCiphertext: input.metadataCiphertext, metadataRecord: input.metadataRecord });
			await tx.update(MiChatRoomMembership, { roomId: current.id }, { joinedEpoch: 1, historyFloor: 1 });
			await tx.update(MiChatRoomInvitation, { roomId: current.id }, { ignored: true });
			const ctx = await roomContext(tx, this.keys.origin, current.id);
			metadata(this.keys.origin, ctx, actor, input.metadataCiphertext, input.metadataRecord, 1, 1);
			const authorization = [current.id, ctx.room.historyVisibleToNewMembers, unpack(input.metadataRecord), ctx.users];
			await commitEpoch(tx, this.keys, ctx, actor, input.initialCommit, this.ids.gen(), { context: ctx, reason: 'genesis', authorization });
			return tx.findOneByOrFail(MiChatRoom, { id: current.id });
		});
		this.events.publishChatRoomStream(room.id, 'accessChanged', null);
		return room;
	}

	private async invitation(tx: EntityManager, ctx: RoomContext, actor: string, inviteId: string) {
		const invite = await tx.findOneBy(MiChatRoomInvitation, { id: inviteId, roomId: ctx.room.id, userId: actor });
		check(invite?.signedInvite && !invite.ignored && !invite.consumedAt && invite.expiresAt && invite.expiresAt.getTime() > Date.now(), 'denied');
		const [signed] = tuple(unpack(invite.signedInvite), 3);
		const fields = tuple(signed, 11);
		const identity = await tx.findOneBy(HeartlinkIdentity, { userId: actor, status: 'active' });
		const owner = ctx.identities.find(i => i.userId === ctx.room.ownerId)!;
		check(identity && fields[3] === identity.identityGen && sameCbor(fields[4], hashStructure(unpack(identity.ik))) &&
			fields[5] === owner.identityGen && fields[6] === ctx.room.policyRev, 'denied');
		verifyRecord(this.keys.origin, ctx, owner.userId, 'room-invite', invite.signedInvite, fields);
		validBundle(identity);
		return invite;
	}

	public async invite(actor: string, input: Invite) {
		await this.chat.checkRoomInvitationBlocks(actor, input.userId);
		const invitation = await this.mutate(actor, input.roomId, [input.userId], async (tx, ctx) => {
			check(actor === ctx.room.ownerId && !ctx.users.includes(input.userId), 'denied');
			check(ctx.members.length < MAX_ROOM_MEMBERS && !ctx.room.isArchived, 'conflict');
			const identity = await tx.findOneBy(HeartlinkIdentity, { userId: input.userId, status: 'active' });
			if (!input.record) {
				check(!identity && !input.previewEnvelope, 'upgrade');
				const previous = await tx.findOneBy(MiChatRoomInvitation, { roomId: input.roomId, userId: input.userId });
				if (previous) {
					check(!previous.signedInvite && !previous.ignored && !previous.consumedAt, 'conflict');
					return previous;
				}
				return tx.save(tx.create(MiChatRoomInvitation, { id: this.ids.gen(), roomId: input.roomId, userId: input.userId }));
			}
			check(identity, 'upgrade');
			const [signed] = tuple(unpack(input.record), 3);
			const fields = tuple(signed, 11);
			const inviteId = fields[1];
			check(typeof inviteId === 'string' && /^[a-zA-Z0-9]{1,32}$/.test(inviteId));
			const expiry = integer(fields[7]);
			check(expiry > Date.now() && expiry <= 8640000000000000);
			binary(fields[8], 16);
			const previewHash = input.previewEnvelope ? hashStructure(unpack(input.previewEnvelope)) : null;
			if (input.previewEnvelope) {
				validBundle(identity);
				const [kem, sealed] = tuple(unpack(input.previewEnvelope), 2);
				binary(kem, 1120);
				const [salt, tag, ciphertext] = tuple(sealed, 3);
				binary(salt, 16);
				binary(tag, 32);
				check(binary(ciphertext).length >= 16);
			}
			const owner = ctx.identities.find(i => i.userId === actor)!;
			verifyRecord(this.keys.origin, ctx, actor, 'room-invite', input.record, [input.roomId, inviteId, input.userId, identity.identityGen,
				hashStructure(unpack(identity.ik)), owner.identityGen, ctx.room.policyRev, expiry, fields[8], previewHash ? ctx.room.metaRev : null, previewHash]);
			const previous = await tx.findOneBy(MiChatRoomInvitation, { roomId: input.roomId, userId: input.userId });
			if (previous?.id === inviteId) {
				check(previous.signedInvite === input.record && !previous.ignored && !previous.consumedAt, 'conflict');
				return previous;
			}
			if (previous) await tx.delete(MiChatRoomInvitation, previous.id);
			const invitation = tx.create(MiChatRoomInvitation, { id: inviteId, roomId: input.roomId, userId: input.userId, signedInvite: input.record,
				nonce: pack(fields[8]), expiresAt: new Date(expiry), inviteeIdentityGen: identity.identityGen, previewMetaRev: previewHash ? ctx.room.metaRev : null,
				previewEnvelope: input.previewEnvelope ?? null, previewCipherHash: previewHash ? toBase64Url(previewHash) : null });
			return tx.save(invitation);
		});
		this.chat.notifyRoomInvitation(actor, invitation);
		return invitation;
	}

	public revoke(actor: string, roomId: string, inviteId: string) {
		return this.mutate(actor, roomId, [], async (tx, ctx) => {
			check(ctx.room.ownerId === actor, 'denied');
			const result = await tx.update(MiChatRoomInvitation, { id: inviteId, roomId, consumedAt: IsNull() }, { ignored: true });
			check(result.affected === 1, 'denied');
		});
	}

	public joinContext(actor: string, roomId: string, inviteId: string) {
		return this.mutate(actor, roomId, [], async (tx, ctx) => {
			const invite = await this.invitation(tx, ctx, actor, inviteId);
			const { room, conversation } = ctx;
			check(conversation && !conversation.pendingRekey && !room.isArchived, 'rekey');
			const head = await tx.findOneByOrFail(HeartlinkConversationEpoch, { convId: ctx.convId, epoch: conversation.currentEpoch });
			const bundles = ctx.identities.map(i => {
				validBundle(i);
				return { userId: i.userId, ik: i.ik, identityGen: i.identityGen, inboxBundle: i.inboxBundle, directoryRev: i.directoryRev,
					securityRev: i.securityRev, ktRef: i.ktRef, certificates: ctx.devices.filter(d => d.userId === i.userId).map(d => ({ ownerCert: d.ownerCert, revoked: !!d.revokedAt })),
					historyFloor: ctx.members.find(m => m.userId === i.userId)?.historyFloor ?? 1 };
			});
			return { convId: ctx.convId, ownerId: room.ownerId, accessRev: conversation.accessRev, rosterRev: room.rosterRev, policyRev: room.policyRev,
				historyVisibleToNewMembers: room.historyVisibleToNewMembers, policyRecord: room.policyRecord, head, bundles, signedInvite: invite.signedInvite!, previewEnvelope: invite.previewEnvelope };
		});
	}

	public join(actor: string, input: Change & { inviteId: string; epochCommit: CommitInput }) {
		return this.mutate(actor, input.roomId, [], async (tx, ctx) => {
			const room = ctx.room;
			const prior = await tx.findOneBy(MiChatRoomInvitation, { id: input.inviteId, roomId: room.id, userId: actor });
			if (prior?.consumedAt && ctx.users.includes(actor)) {
				const receipt = await tx.findOneBy(HeartlinkConversationEpoch, { convId: ctx.convId, opId: input.epochCommit.opId, actorId: actor });
				check(receipt?.requestHash === epochRequestHash(actor, input.epochCommit) && sameCbor(tuple(unpack(receipt.membershipAuth), 4)[3], [unpack(prior.signedInvite!), unpack(input.record)]), 'conflict');
				return receipt;
			}
			const invite = await this.invitation(tx, ctx, actor, input.inviteId);
			check(!ctx.users.includes(actor) && ctx.members.length < MAX_ROOM_MEMBERS && !room.isArchived, 'conflict');
			check(ctx.conversation && !ctx.conversation.pendingRekey, 'rekey');
			const epoch = ctx.conversation.currentEpoch + 1;
			await tx.insert(MiChatRoomMembership, { id: this.ids.gen(), roomId: room.id, userId: actor, joinedEpoch: epoch, historyFloor: room.historyVisibleToNewMembers ? 1 : epoch });
			await tx.update(MiChatRoom, room.id, { rosterRev: room.rosterRev + 1 });
			const post = await roomContext(tx, this.keys.origin, room.id);
			verifyRecord(this.keys.origin, post, actor, 'room-accept', input.record, [room.id, input.inviteId, actor, hashStructure(unpack(invite.signedInvite!)),
				fromBase64Url(ctx.conversation.headHash), room.rosterRev, room.policyRev]);
			const result = await commitEpoch(tx, this.keys, post, actor, input.epochCommit, this.ids.gen(), { context: post, reason: 'join', authorization: [unpack(invite.signedInvite!), unpack(input.record)] });
			await tx.update(MiChatRoomInvitation, invite.id, { consumedAt: new Date() });
			return result.epoch;
		}, true);
	}

	public update(actor: string, input: { roomId: string; metadataCiphertext?: string; metadataRecord?: string; policyRecord?: string; historyVisibleToNewMembers?: boolean }) {
		return this.mutate(actor, input.roomId, [], async (tx, ctx) => {
			const room = ctx.room;
			check(actor === room.ownerId, 'denied');
			check(input.historyVisibleToNewMembers !== undefined || input.metadataCiphertext !== undefined);
			if (input.historyVisibleToNewMembers !== undefined) {
				check(input.policyRecord);
				verifyRecord(this.keys.origin, ctx, actor, 'room-policy', input.policyRecord, [room.id, room.policyRev + 1, input.historyVisibleToNewMembers]);
				room.historyVisibleToNewMembers = input.historyVisibleToNewMembers;
				room.policyRev++;
				room.policyRecord = input.policyRecord;
			}
			if (input.metadataCiphertext !== undefined) {
				check(input.metadataRecord);
				metadata(this.keys.origin, ctx, actor, input.metadataCiphertext, input.metadataRecord, room.metaRev + 1, room.currentEpoch);
				room.metadataCiphertext = input.metadataCiphertext;
				room.metadataRecord = input.metadataRecord;
				room.metaRev++;
			}
			return tx.save(room);
		}, true);
	}

	private async control(tx: EntityManager, ctx: RoomContext, actor: string, kind: string, record: string) {
		const conv = ctx.conversation!;
		const operation = unpack(record);
		const [, signer] = tuple(operation, 3);
		const device = typeof signer === 'string' ? activeDevice(ctx, actor, signer) : null;
		const time = Math.max(Date.now(), Number(conv.lastCreatedAt));
		const body = [this.keys.origin, fromBase64Url(conv.convId), this.ids.gen(), BigInt(conv.nextConvSeq), kind, null, actor, device?.deviceId ?? null,
			time, null, null, hashStructure(operation), fromBase64Url(conv.headHash), ctx.directoryRev, hashStructure(device ? unpack(device.ownerCert) : signer),
			fromBase64Url(conv.lastReceiptHash), this.keys.stampKeyId];
		const stamp = this.keys.signControl(body);
		await tx.insert(HeartlinkRoomControl, { convId: conv.convId, convSeq: conv.nextConvSeq, kind, record, stampBody: pack(body), serverStamp: pack(stamp) });
		await appendSyncSlots(tx, ctx.users, conv.convId, conv.nextConvSeq);
		await tx.update(HeartlinkConversation, conv.convId, { accessRev: conv.accessRev + 1, pendingRekey: true, nextConvSeq: String(BigInt(conv.nextConvSeq) + 1n),
			lastCreatedAt: String(time), lastReceiptHash: toBase64Url(hashStructure([body, stamp])) });
		return pack([body, stamp]);
	}

	public remove(actor: string, input: Change & { userId: string; opId: string; epochCommit?: CommitInput }, kick: boolean) {
		return this.mutate(actor, input.roomId, [input.userId], async (tx, ctx) => {
			const { room, conversation: conv } = ctx;
			check(conv && ctx.members.some(m => m.userId === input.userId) && (kick ? actor === room.ownerId : actor === input.userId && !input.epochCommit), 'denied');
			const kind = kick ? 'room-kick' : 'room-leave';
			verifyRecord(this.keys.origin, ctx, actor, kind, input.record, [room.id, input.userId, fromBase64Url(conv.headHash), room.rosterRev, input.opId]);
			await this.control(tx, ctx, actor, kind, input.record);
			await tx.delete(MiChatRoomMembership, { roomId: room.id, userId: input.userId });
			await tx.update(MiChatRoomInvitation, { roomId: room.id, userId: input.userId }, { ignored: true });
			await tx.update(MiChatRoom, room.id, { rosterRev: room.rosterRev + 1 });
			if (input.epochCommit) await this.rekeyLocked(tx, await roomContext(tx, this.keys.origin, room.id), actor, input.epochCommit);
		}, true);
	}

	private async rekeyLocked(tx: EntityManager, ctx: RoomContext, actor: string, input: CommitInput) {
		check(ctx.users.includes(actor) && ctx.conversation, 'denied');
		const head = await tx.findOneByOrFail(HeartlinkConversationEpoch, { convId: ctx.convId, epoch: ctx.conversation.currentEpoch });
		const barriers = await tx.find(HeartlinkRoomControl, { where: { convId: ctx.convId, convSeq: MoreThan(head.convSeq) }, order: { convSeq: 'ASC' } });
		const authorization = barriers.map(b => unpack(b.record));
		return (await commitEpoch(tx, this.keys, ctx, actor, input, this.ids.gen(), { context: ctx, reason: 'rekey', authorization })).epoch;
	}

	public rekey(actor: string, roomId: string, input: CommitInput) {
		return this.mutate(actor, roomId, [], (tx, ctx) => this.rekeyLocked(tx, ctx, actor, input), true);
	}

	public terminate(actor: string, input: { roomId: string; authority: 'owner' | 'moderation'; expectedParent: string; expectedRev: number; opId: string; record?: string }) {
		return this.mutate(actor, input.roomId, [], async (tx, ctx) => {
			const conv = ctx.conversation!;
			check(conv.headHash === input.expectedParent && ctx.room.rosterRev === input.expectedRev, 'conflict');
			const body = [ctx.room.id, fromBase64Url(conv.convId), fromBase64Url(conv.headHash), input.expectedRev, input.opId, input.authority, actor];
			let record: string;
			if (input.authority === 'owner') {
				check(ctx.room.ownerId === actor && input.record, 'denied');
				verifyRecord(this.keys.origin, ctx, actor, 'room-end', input.record, body);
				record = input.record;
			} else {
				check(input.authority === 'moderation' && await this.roles.isModerator({ id: actor }), 'denied');
				record = pack([body, hashStructure(unpack(this.keys.moderationPublicKey())), this.keys.signTermination(body)]);
			}
			const stamp = await this.control(tx, ctx, actor, 'room-end', record);
			const terminatedAt = new Date();
			await tx.update(MiChatRoom, ctx.room.id, { terminatedAt, terminationRecord: record, terminationStamp: stamp });
			await tx.update(MiChatRoomInvitation, { roomId: ctx.room.id, consumedAt: IsNull() }, { ignored: true });
			await tx.update(HeartlinkBlob, { convId: conv.convId }, { uploadState: 'released', referenceExpiry: terminatedAt });
			return { record, stamp };
		}, true);
	}

	public async pendingHistory(actor: string, roomId: string) {
		await this.chat.checkChatAvailability(actor, 'write');
		return this.db.transaction('REPEATABLE READ', async tx => {
			const room = await tx.findOneBy(MiChatRoom, { id: roomId, ownerId: actor, protocolVersion: 1, terminatedAt: IsNull() });
			check(room, 'denied');
			const convId = toBase64Url(computeRoomConvId(this.keys.origin, roomId));
			const metadataEpoch = room.metadataRecord ? integer(tuple(tuple(unpack(room.metadataRecord), 3)[0], 4)[2]) : 0;
			const refreshMetadata = metadataEpoch > 0 && await tx.existsBy(MiChatRoomMembership, { roomId, historyFloor: MoreThan(metadataEpoch) });
			// Only suggest missing envelopes for the identity that accepted the invitation.
			// The client verifies the signed join before wrapping, and grant rechecks membership under lock.
			const recipients = await tx.createQueryBuilder(HeartlinkIdentity, 'identity')
				.innerJoin(MiChatRoomMembership, 'member', 'member.userId = identity.userId AND member.roomId = :roomId AND member.historyFloor = 1', { roomId })
				.innerJoin(MiChatRoomInvitation, 'invite', 'invite.userId = member.userId AND invite.roomId = member.roomId AND invite.consumedAt IS NOT NULL AND invite.inviteeIdentityGen = identity.identityGen')
				.where('identity.status = :active', { active: 'active' })
				.select(['identity.userId', 'identity.inboxBundle']).getMany();
			const keys: Record<string, string> = {};
			for (const recipient of recipients) {
				const bundle = tuple(unpack(recipient.inboxBundle), 8);
				if (integer(bundle[4]) <= Date.now() && Date.now() < integer(bundle[5])) keys[recipient.userId] = toBase64Url(sha384(binary(bundle[3], 1216)));
			}
			if (!Object.keys(keys).length) return { items: [], refreshMetadata };
			const prior = await tx.findOne(HeartlinkIdentity, { where: { userId: actor, status: 'reset' }, order: { identityGen: 'DESC' } });
			const query = tx.createQueryBuilder(MiChatRoomMembership, 'member')
				.innerJoin(HeartlinkKeyEnvelope, 'source', 'source.convId = :convId AND source.recipientKind = :account AND source.recipientId = :actor AND source.epoch < member.joinedEpoch', { convId, account: 'account', actor })
				.where('member.roomId = :roomId AND member.userId IN (:...recipients)', { roomId, recipients: Object.keys(keys) })
				.andWhere(qb => 'NOT EXISTS ' + qb.subQuery().select('1').from(HeartlinkKeyEnvelope, 'recipient')
					.leftJoin(HeartlinkDevice, 'issuer', 'issuer.deviceId = recipient.issuerDeviceId')
					.where('recipient.convId = source.convId AND recipient.epoch = source.epoch AND recipient.recipientKind = :account AND recipient.recipientId = member.userId')
					.andWhere('recipient.recipientKeyHash = (CAST(:keys AS jsonb) ->> member."userId")')
					.andWhere('(recipient.purpose = :direct OR (issuer.deviceId IS NOT NULL AND issuer.revokedAt IS NULL))').getQuery(),
				{ keys: JSON.stringify(keys), direct: 'epoch-key' });
			// Ownership survives a reset, but that identity can no longer open the earlier epochs.
			if (prior) {
				query.innerJoin(HeartlinkConversationEpoch, 'epoch', 'epoch.convId = source.convId AND epoch.epoch = source.epoch')
					.andWhere('EXISTS (SELECT 1 FROM jsonb_array_elements(epoch."directoryRev") entry WHERE entry->>0 = :actor AND CAST(entry->>1 AS integer) > :after)', { after: prior.directoryRev });
			}
			const items = await query.select('member.userId', 'userId').addSelect('member.joinedEpoch', 'joinedEpoch').addSelect('source.epoch', 'epoch')
				.orderBy('member.joinedEpoch', 'ASC').addOrderBy('source.epoch', 'DESC').limit(16)
				.getRawMany<{ userId: string; joinedEpoch: number; epoch: number }>();
			return { items, refreshMetadata };
		});
	}

	public async grant(actor: string, input: Change & { userId: string; joinReceiptHash: string; epoch: number; envelope: string; grantId: string }) {
		const result = await this.mutate(actor, input.roomId, [], async (tx, ctx) => {
			const member = ctx.members.find(m => m.userId === input.userId);
			const issuer = ctx.members.find(m => m.userId === actor);
			check(member && actor !== input.userId && (actor === ctx.room.ownerId || issuer && issuer.joinedEpoch < member.joinedEpoch && issuer.historyFloor <= input.epoch), 'denied');
			check(member.historyFloor === 1 && input.epoch > 0 && input.epoch < member.joinedEpoch, 'denied');
			const join = await tx.findOneByOrFail(HeartlinkConversationEpoch, { convId: ctx.convId, epoch: member.joinedEpoch, actorId: member.userId });
			check(this.keys.verifyControl(unpack(join.stampBody!), unpack(join.serverStamp!)), 'denied');
			const receiptHash = hashStructure([unpack(join.stampBody!), unpack(join.serverStamp!)]);
			check(input.joinReceiptHash === toBase64Url(receiptHash), 'denied');
			const authorization = tuple(unpack(join.membershipAuth), 4)[3];
			const [invite] = tuple(authorization, 2);
			const fields = tuple(tuple(invite, 3)[0], 11);
			const policyRev = integer(fields[6]);
			check(await tx.existsBy(HeartlinkKeyEnvelope, { convId: ctx.convId, epoch: input.epoch, recipientKind: 'account', recipientId: actor }), 'denied');
			const identity = ctx.identities.find(i => i.userId === member.userId)!;
			check(fields[2] === member.userId && fields[3] === identity.identityGen && sameCbor(fields[4], hashStructure(unpack(identity.ik))), 'denied');
			const keyHash = sha384(binary(validBundle(identity)[3], 1216));
			const envelope = unpack(input.envelope);
			const [kem, sealed] = tuple(envelope, 2);
			const [salt, tag, cipher] = tuple(sealed, 3);
			binary(salt, 16); binary(tag, 32); binary(cipher, 48);
			const row = ['account', member.userId, identity.inboxGen, hashStructure(envelope)];
			const root = T(this.keys.origin, 'envelopes', [row]);
			const device = verifyRecord(this.keys.origin, ctx, actor, 'history-grant', input.record, [ctx.room.id, policyRev, member.userId, receiptHash, input.epoch, input.epoch, root]);
			const key = { convId: ctx.convId, epoch: input.epoch, recipientKind: 'account', recipientId: member.userId, keyGen: identity.inboxGen, purpose: 'history', grantId: input.grantId };
			const old = await tx.findOneBy(HeartlinkKeyEnvelope, key);
			if (old) check(old.grantSig === input.record && old.sealedKey === pack(sealed), 'conflict');
			// A joining member had no sync slots when these messages were sent.
			// Append only this authorized epoch after the recipient's cursor, under the same subject lock.
			const prior = await tx.findOne(HeartlinkSyncSlot, { where: { userId: member.userId }, order: { position: 'DESC' } });
			const missing = tx.createQueryBuilder(MiChatMessage, 'msg')
				.select(':recipient, CAST(:position AS bigint) + ROW_NUMBER() OVER (ORDER BY msg."convSeq"), msg."convId", msg."convSeq"')
				.leftJoin(HeartlinkSyncSlot, 'slot', 'slot.userId = :recipient AND slot.convId = msg.convId AND slot.convSeq = msg.convSeq')
				.where('msg.convId = :convId AND msg.epoch = :epoch AND msg.kind = :kind AND msg.wire IS NOT NULL AND slot.position IS NULL')
				.setParameters({ recipient: member.userId, position: prior?.position ?? '0', convId: ctx.convId, epoch: input.epoch, kind: 'message' });
			await tx.createQueryBuilder().insert().into(HeartlinkSyncSlot, ['userId', 'position', 'convId', 'convSeq']).valuesFromSelect(missing).execute();
			if (old) return old;
			return tx.save(tx.create(HeartlinkKeyEnvelope, { ...key, issuerDeviceId: device.deviceId, recipientKeyHash: toBase64Url(keyHash), kemCt: toBase64Url(binary(kem, 1120)),
				sealedKey: pack(sealed), proof: pack(['envelopes', 1, 0, row, buildInclusionProof(this.keys.origin, 'envelopes', [row], 0)]), grantSig: input.record }));
		});
		this.events.publishMainStream(input.userId, 'heartlinkEpochCommitted', { convId: result.convId });
		return result;
	}
}
