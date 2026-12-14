/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource, In, LessThan, MoreThan, MoreThanOrEqual } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { computeAccessHash, computeAuthStateHash, computeCiphertextHash, computeDmConvId, computeReceiptHash, computeWireHash, fromBase64Url, hashStructure, hybridVerify, sameCbor, sha384, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor, EpochCommit, MessageKind, MessageWire, StampBody } from '@trekker-camp/heartlink-crypto';
import type { MiAccessToken } from '@/models/AccessToken.js';
import { activeGrant, checkAgentScope } from './agent-access.js';
import { DI } from '@/di-symbols.js';
import { HeartlinkCaseHold, HeartlinkBlob, HeartlinkRoomControl, HeartlinkConversation, HeartlinkConversationEpoch, HeartlinkDeliveryOutbox, HeartlinkPrunedSlot, HeartlinkSpentSend, HeartlinkSyncSlot, HeartlinkDevice, HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkMessageTombstone, MiChatRoom, MiChatRoomMembership, MiChatApproval, MiChatMessage, MiUser } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { ChatService } from '@/core/ChatService.js';
import { MiDriveFile } from '@/models/DriveFile.js';
import { chainId, HeartlinkRetentionService, replayId } from './HeartlinkRetentionService.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { activeDevice, appendSyncSlots, commitEpoch, dmContext, roomContext, stale } from './epochs.js';
import type { CommitInput, DmContext } from './epochs.js';
import { accessFloor } from './room-access.js';
import { decryptRoomTextAtRest, encryptRoomTextAtRest, MAX_STORED_ROOM_TEXT_LENGTH, textStorageScope } from './room-at-rest.js';
import { bindFiles } from './HeartlinkFileService.js';
import { binary, check, integer, lockUsers, pack, pair, sortedUsers, tuple, unpack } from './protocol.js';

export interface SendInput {
	wire: string;
	expectedEpochHash: string;
	initialCommit?: CommitInput;
}

interface DmRequest {
	toUserId: string;
	deviceId: string;
	clientMsgId: string;
	signature: string;
	text?: string;
	fileId?: string;
}

export function tombstoneAnchor(message: MiChatMessage, deletedAt: string) {
	return { messageId: message.id, convId: message.convId!, convSeq: message.convSeq!, fromUserId: message.fromUserId,
		serverCreatedAt: message.serverCreatedAt!, deletedAt, wireHash: message.wireHash!, frankingTag: message.frankingTag!,
		stampBody: message.stampBody!, serverStamp: message.serverStamp! };
}

function epochProjection(e: HeartlinkConversationEpoch) {
	return { convId: e.convId, epoch: e.epoch, parentHash: e.parentHash, commitHash: e.commitHash, manifest: e.manifest,
		signatures: e.signatures, membershipAuth: e.membershipAuth, directoryRev: e.directoryRev, accessHash: e.accessHash,
		envelopeRoot: e.envelopeRoot, convSeq: e.convSeq, stampBody: e.stampBody, serverStamp: e.serverStamp };
}

// Each DM epoch occupies one slot. All remaining slots follow the first accepted
// reply, even if that message is later deleted or pruned. An upload may create
// its epoch before any message exists.
function hasEncryptedReply(conv: HeartlinkConversation | null) {
	return conv != null && BigInt(conv.nextConvSeq) > BigInt(conv.currentEpoch) + 1n;
}

@Injectable()
export class HeartlinkDmService {
	constructor(
		@Inject(DI.db) private db: DataSource,
		private keys: HeartlinkKeyService,
		private ids: IdService,
		private chat: ChatService,
		private events: GlobalEventService,
		private retention: HeartlinkRetentionService,
	) {}

	private async mode(tx: EntityManager, actor: string, peer: string) {
		const [userA, userB] = sortedUsers([actor, peer]);
		if (hasEncryptedReply(await tx.findOneBy(HeartlinkConversation, { userA, userB }))) return 'encrypted' as const;
		if (await this.receivedRequest(tx, actor, peer)) return 'reply' as const;
		return 'request' as const;
	}

	private receivedRequest(tx: EntityManager, actor: string, peer: string) {
		return tx.existsBy(MiChatMessage, { fromUserId: peer, toUserId: actor, encryptionVersion: 0, kind: 'request' });
	}

	private async checkPeer(tx: EntityManager, actor: string, peer: string) {
		const user = await tx.findOneBy(MiUser, { id: peer });
		check(user, 'denied');
		await this.chat.checkDmPermission({ id: actor }, user);
	}

	public async status(actor: string, peer: string) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			await this.checkPeer(tx, actor, peer);
			return { mode: await this.mode(tx, actor, peer) };
		});
	}

	/** Let clients match mixed-history searches locally without sending encrypted search terms. */
	public async plainHistory(actor: string, peer: string | undefined, untilId: string | undefined, limit: number) {
		await this.chat.checkChatAvailability(actor, 'read');
		const query = this.db.getRepository(MiChatMessage).createQueryBuilder('m')
			.select(['m.id', 'm.text', 'm.kind'])
			.where('m.encryptionVersion = 0 AND m.toUserId IS NOT NULL AND m.toRoomId IS NULL AND m.text IS NOT NULL')
			.andWhere('(m.fromUserId = :actor OR m.toUserId = :actor)', { actor });
		if (peer) query.andWhere('(m.fromUserId = :peer AND m.toUserId = :actor OR m.toUserId = :peer AND m.fromUserId = :actor)', { peer });
		if (untilId) query.andWhere('m.id < :untilId', { untilId });
		const rows = await query.orderBy('m.id', 'DESC').limit(limit).getMany();
		return rows.map(row => ({ id: row.id, text: decryptRoomTextAtRest(this.keys.origin, textStorageScope(row), row.text) }));
	}

	public async sendRequest(actor: string, input: DmRequest) {
		const { toUserId: peer, deviceId, clientMsgId, signature } = input;
		const { origin } = this.keys;
		const text = input.text?.trim() ? input.text : null;
		const fileId = input.fileId ?? null;
		check(text != null || fileId != null);
		const accepted = await this.db.transaction(async tx => {
			// Serialize the first two sends and the first epoch with the same pair of account locks.
			await lockUsers(tx, [actor, peer]);
			await this.checkPeer(tx, actor, peer);
			const identity = await tx.findOneBy(HeartlinkIdentity, { userId: actor, status: 'active' });
			check(identity, 'upgrade');
			const device = await tx.findOneBy(HeartlinkDevice, { userId: actor, deviceId, identityGen: identity.identityGen });
			check(device && device.kind === 'full' && !device.revokedAt, 'revoked');
			const cert = tuple(tuple(unpack(device.ownerCert), 2)[0], 9);
			check(integer(cert[6]) <= Date.now() && Date.now() < integer(cert[7]), 'revoked');
			check(hybridVerify(origin, 'dm-request', [actor, peer, deviceId, clientMsgId, text, fileId], pair(unpack(signature)), pair(unpack(device.signPk))), 'denied');
			const convId = toBase64Url(computeDmConvId(origin, actor, peer));
			const replay = await tx.findOneBy(MiChatMessage, { fromUserId: actor, senderDeviceId: deviceId, clientMsgId, encryptionVersion: 0, kind: 'request' });
			if (replay) {
				check(replay.toUserId === peer && replay.fileId === fileId && decryptRoomTextAtRest(origin, textStorageScope(replay), replay.text) === text, 'conflict');
				return { message: replay, convId };
			}
			check(await this.mode(tx, actor, peer) === 'request', 'upgrade');
			if (fileId) check(await tx.existsBy(MiDriveFile, { id: fileId, userId: actor }), 'denied');
			const message = tx.create(MiChatMessage, {
				id: this.ids.gen(), fromUserId: actor, toUserId: peer, toRoomId: null, senderDeviceId: deviceId,
				encryptionVersion: 0, kind: 'request', clientMsgId, fileId, reads: [actor], reactions: [],
			});
			message.text = encryptRoomTextAtRest(origin, textStorageScope(message)!, text);
			check(message.text == null || message.text.length <= MAX_STORED_ROOM_TEXT_LENGTH);
			await tx.insert(MiChatMessage, message);
			// Sequence zero precedes the encrypted log. It never creates a conversation or a sync slot.
			await tx.insert(HeartlinkDeliveryOutbox, { messageId: message.id, convId, convSeq: '0' });
			return { message, convId };
		});
		await this.retention.deliver(accepted.convId).catch(() => { /* The outbox survives a notification outage. */ });
		return accepted.message;
	}

	private async approve(tx: EntityManager, actor: string, peer: string) {
		if (!await tx.existsBy(MiChatApproval, { userId: actor, otherId: peer })) {
			await tx.insert(MiChatApproval, { id: this.ids.gen(), userId: actor, otherId: peer });
		}
	}

	private async context(tx: EntityManager, actor: string, peer: string) {
		await lockUsers(tx, [actor, peer]);
		await this.checkPeer(tx, actor, peer);
		const ctx = await dmContext(tx, this.keys.origin, actor, peer);
		if (!hasEncryptedReply(ctx.conversation)) check(await this.receivedRequest(tx, actor, peer), 'denied');
		return ctx;
	}

	private notifyEpoch(context: DmContext) {
		for (const userId of context.users) this.events.publishMainStream(userId, 'heartlinkEpochCommitted', { convId: context.convId });
	}

	public async commit(actor: string, peer: string, input: CommitInput) {
		const { context, result } = await this.db.transaction(async tx => {
			const context = await this.context(tx, actor, peer);
			return { context, result: await commitEpoch(tx, this.keys, context, actor, input, this.ids.gen()) };
		});
		if (result.fresh) this.notifyEpoch(context);
		return epochProjection(result.epoch);
	}

	public async send(actor: string, peer: string, input: SendInput, kind: MessageKind, targetId: string | null, room = false, token?: MiAccessToken) {
		const origin = this.keys.origin;
		check(typeof input.wire === 'string' && input.wire.length <= 43691);
		const fields = tuple(unpack(input.wire), 6);
		const hdr = tuple(fields[0], 14);
		const [version, suite, rawId, epoch, epochHash, action, target, sender, deviceId, delegation, clientId, counter, previous, reaction] = hdr;
		check(version === 1 && suite === 1 && action === kind && target === targetId && actor === sender && (token ? typeof delegation === 'string' && !room && kind === 'message' : delegation === null));
		check(typeof deviceId === 'string' && (kind === 'unreact' ? typeof reaction === 'string' : reaction === null));
		check((typeof counter === 'number' && Number.isSafeInteger(counter) || typeof counter === 'bigint') && counter >= 0 && BigInt(counter) <= 0x7fffffffffffffffn);
		const convId = toBase64Url(binary(rawId, 48));
		const epochNumber = integer(epoch);
		const clientMsgId = toBase64Url(binary(clientId, 16));
		const expected = toBase64Url(binary(epochHash, 48));
		if (previous !== null) binary(previous, 48);
		for (const value of fields.slice(1, 3)) {
			const [salt, commitment, ciphertext] = tuple(value, 3);
			binary(salt, 16);
			binary(commitment, 32);
			check(binary(ciphertext).length >= 16);
		}
		for (const value of tuple(fields[3], 2)) binary(value, 48);
		check(Array.isArray(fields[4]) && fields[4].length <= 32 && (kind === 'message' || fields[4].length === 0));
		const sig = pair(fields[5]);
		const wire = fields as MessageWire;
		const wireHash = toBase64Url(computeWireHash(wire));
		const result = await this.db.transaction(async tx => {
			const ctx = room ? await roomContext(tx, origin, peer) : await this.context(tx, actor, peer);
			const firstReply = !room && !hasEncryptedReply(ctx.conversation);
			if (token) check(!firstReply, 'scope');
			if (firstReply) check(kind === 'message', 'denied');
			let floor = 1;
			if (room) {
				await this.chat.checkChatAvailability(actor, 'write');
				check(ctx.conversation && !input.initialCommit, 'denied');
				floor = await accessFloor(tx, actor, ctx.conversation, true);
			}
			check(ctx.convId === convId);
			const g = token ? await activeGrant(tx, origin, actor, token.id, token.token) : null;
			if (g) { check(g.delegationId === delegation && g.agentDeviceId === deviceId, 'scope'); checkAgentScope(g, origin, convId, true); }
			const device = g ? { ownerCert: g.cert, signPk: pack(tuple(tuple(unpack(g.cert), 2)[0], 16)[6]) } : activeDevice(ctx, actor, deviceId);
			check(hybridVerify(origin, 'message', [hdr, hashStructure(fields[1]), hashStructure(fields[2]), fields[3], fields[4]], sig, pair(unpack(device.signPk))));
			check(!await tx.existsBy(HeartlinkSpentSend, { replayId: replayId(convId, deviceId, clientMsgId) }), 'conflict');
			const replay = await tx.findOneBy(MiChatMessage, { convId, senderDeviceId: deviceId, clientMsgId });
			if (replay) {
				check(replay.wireHash === wireHash, 'conflict');
				return { message: replay, fresh: false, epochChanged: false, ctx };
			}
			let epochChanged = false;
			if (input.initialCommit) {
				check(kind === 'message' && epochNumber === 1);
				epochChanged = (await commitEpoch(tx, this.keys, ctx, actor, input.initialCommit, this.ids.gen())).fresh;
			}
			const conv = ctx.conversation;
			if (!conv || expected !== conv.headHash || input.expectedEpochHash !== expected || epochNumber !== conv.currentEpoch) return stale(tx, conv);
			check(!conv.pendingRekey, 'rekey');
			const issued = await tx.findBy(HeartlinkKeyEnvelope, { convId, epoch: epochNumber, recipientKind: 'agent' });
			for (const e of issued) {
				const valid = ctx.grants.some(grant => grant.delegationId === e.recipientId && grant.expiresAt.getTime() > Date.now());
				check(valid, 'rekey');
			}
			if (g) check(issued.some(e => e.recipientId === g.delegationId), 'scope');
			const active = await tx.findOne(MiChatMessage, { where: { convId, epoch: epochNumber, senderDeviceId: deviceId }, order: { senderCounter: 'DESC' } });
			const spent = await tx.findOne(HeartlinkSpentSend, { where: { chainId: chainId(convId, deviceId, epochNumber) }, order: { senderCounter: 'DESC' } });
			const last = spent && (!active || BigInt(spent.senderCounter) > BigInt(active.senderCounter!)) ? spent : active;
			check((last?.wireHash ?? null) === (previous === null ? null : toBase64Url(binary(previous, 48))) && (!last || BigInt(counter) > BigInt(last.senderCounter!)), 'conflict');

			let targetMessage: MiChatMessage | null = null;
			if (targetId) {
				targetMessage = await tx.findOneBy(MiChatMessage, { id: targetId, convId, kind: 'message' });
				check(targetMessage?.wire && targetMessage.epoch! >= floor && (kind === 'delete' ? targetMessage.fromUserId === actor : targetMessage.fromUserId !== actor), 'denied');
				if (kind === 'react') {
					const added = await tx.countBy(MiChatMessage, { convId, targetId, kind: 'react' });
					const removed = await tx.countBy(MiChatMessage, { convId, targetId, kind: 'unreact' });
					check(added - removed < 100, 'conflict');
				}
				if (kind === 'unreact') {
					check(typeof reaction === 'string' && await tx.existsBy(MiChatMessage, { id: reaction, convId, targetId, kind: 'react', fromUserId: actor }));
					check(!await tx.existsBy(MiChatMessage, { reactionOpRef: reaction, convId, kind: 'unreact' }), 'conflict');
				}
			}
			const identity = ctx.identities.find(i => i.userId === actor)!;
			const head = await tx.findOneByOrFail(HeartlinkConversationEpoch, { convId, epoch: epochNumber });
			const seq = BigInt(conv.nextConvSeq);
			const time = Math.max(Date.now(), Number(conv.lastCreatedAt));
			const id = this.ids.gen();
			const auth = computeAuthStateHash(origin, actor, identity.identityGen, pair(unpack(identity.ik)), deviceId, unpack(device.ownerCert),
				wire[0][4], fromBase64Url(head.accessHash), ctx.directoryRev, identity.securityRev);
			const body: StampBody = [origin, wire[0][2], id, seq, kind, targetId, actor, deviceId, time, computeCiphertextHash(origin, wire),
				wire[3], computeWireHash(wire), wire[0][4], ctx.directoryRev, auth, fromBase64Url(conv.lastReceiptHash), this.keys.stampKeyId];
			const stamp = this.keys.stamp(body, wire);
			const message = tx.create(MiChatMessage, { id, convId, epoch: epochNumber, fromUserId: actor, toUserId: room ? null : peer, toRoomId: room ? peer : null, text: null, fileId: null, uri: null,
				reads: [], reactions: [], encryptionVersion: 1, convSeq: String(seq), serverCreatedAt: String(time), senderDeviceId: deviceId, clientMsgId,
				senderCounter: String(counter), wire: input.wire, wireHash, frankingTag: pack(wire[3]), stampBody: pack(body), serverStamp: pack(stamp[1]),
				kind, targetId, delegationId: g?.delegationId ?? null, reactionOpRef: wire[0][13] });
			await bindFiles(tx, actor, convId, id, wire[4]);
			await tx.insert(MiChatMessage, message);
			await appendSyncSlots(tx, ctx.users, convId, String(seq));
			await tx.insert(HeartlinkDeliveryOutbox, { messageId: id, convId, convSeq: String(seq) });
			if (kind === 'delete' && targetMessage) {
				await tx.insert(HeartlinkMessageTombstone, { ...tombstoneAnchor(targetMessage, String(time)), deleteEventId: id });
				const held = await tx.findBy(HeartlinkCaseHold, { convId, convSeq: targetMessage.convSeq!, active: true });
				for (const hold of held) {
					hold.deleteEventId = id;
					hold.deleteReceipt = pack([body, stamp[1]]);
					await tx.save(hold);
				}
				await tx.update(HeartlinkBlob, { messageId: targetMessage.id }, { uploadState: 'released', referenceExpiry: new Date(time) });
				await tx.update(MiChatMessage, { id: targetMessage.id }, { wire: null });
			}
			await tx.update(HeartlinkConversation, { convId }, { nextConvSeq: String(seq + 1n), lastCreatedAt: String(time), lastReceiptHash: toBase64Url(computeReceiptHash(stamp)) });
			if (!room && kind === 'message') {
				await this.approve(tx, actor, peer);
				if (firstReply) await this.approve(tx, peer, actor);
			}
			return { message, fresh: true, epochChanged, ctx };
		});
		if (result.epochChanged) this.notifyEpoch(result.ctx);
		await this.retention.deliver(convId);
		return result.message;
	}

	public async control(actor: string, targetId: string, input: SendInput, kind: 'delete' | 'react' | 'unreact') {
		const target = await this.db.manager.findOneBy(MiChatMessage, { id: targetId });
		if (target?.toRoomId && target.encryptionVersion === 1) return this.send(actor, target.toRoomId, input, kind, targetId, true);
		check(target && (target.fromUserId === actor || target.toUserId === actor) && target.toUserId && target.encryptionVersion === 1, 'denied');
		return this.send(actor, target.fromUserId === actor ? target.toUserId : target.fromUserId, input, kind, targetId);
	}

	private async authorize(tx: EntityManager, userId: string, convId: string) {
		await this.chat.checkChatAvailability(userId, 'read');
		const conv = await tx.findOneBy(HeartlinkConversation, { convId });
		check(conv, 'denied');
		return { conv, floor: await accessFloor(tx, userId, conv) };
	}

	// A late joiner cannot reconstruct earlier members' history floors from the epochs they can read.
	// Return just the signed head's roster boundaries and subsequent removal receipts, never older records.
	private async rekeyContext(tx: EntityManager, roomId: string, head: HeartlinkConversationEpoch) {
		const { convId } = head;
		const members = await tx.findBy(MiChatRoomMembership, { roomId });
		const floors = new Map(members.map(m => [m.userId, m.historyFloor]));
		const removals = await tx.find(HeartlinkRoomControl, { where: { convId, convSeq: MoreThan(head.convSeq) }, order: { convSeq: 'ASC' } });
		// Removing a member deletes their membership row. Recover the boundary at their latest join.
		const removed = new Set(removals.map(r => String(tuple(tuple(unpack(r.record), 3)[0], 5)[1])));
		let before = head.epoch + 1;
		while (removed.size) {
			const batch = await tx.find(HeartlinkConversationEpoch, {
				where: { convId, actorId: In([...removed]), epoch: LessThan(before) }, order: { epoch: 'DESC' }, take: 16,
				select: { actorId: true, manifest: true, epoch: true, membershipAuth: true },
			});
			for (const e of batch) {
				const [header] = unpack(e.manifest) as EpochCommit;
				if (header[4] !== 'join' || !removed.delete(e.actorId)) continue;
				const accounts = tuple(unpack(e.membershipAuth), 4)[0] as Cbor[][];
				const shared = computeAccessHash(this.keys.origin, header[6], header[5], accounts, [], true, 1);
				floors.set(e.actorId, sameCbor(shared, header[7]) ? 1 : e.epoch);
			}
			if (batch.length < 16) break;
			before = batch.at(-1)!.epoch;
		}
		return {
			floors: head.directoryRev.map(([userId]) => ({ userId, historyFloor: floors.get(userId) ?? 1 })),
			removals: removals.map(({ record, stampBody, serverStamp }) => ({ record, stampBody, serverStamp })),
		};
	}

	public async epochs(userId: string, convId: string, fromEpoch: number, limit: number, cursor?: string, token?: MiAccessToken | null) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const { conv: conversation, floor } = await this.authorize(tx, userId, convId);
			const grant = token && await activeGrant(tx, this.keys.origin, userId, token.id, token.token);
			if (grant) checkAgentScope(grant, this.keys.origin, convId);
			const scope = ['epochs', grant?.delegationId ?? null, userId, convId, fromEpoch, limit];
			const start = cursor ? Number(this.keys.readCursor(scope, cursor)) + 1 : fromEpoch;
			const allowed = grant && await tx.findBy(HeartlinkKeyEnvelope, { convId, recipientKind: 'agent', recipientId: grant.delegationId, epoch: MoreThanOrEqual(Math.max(start, floor)) });
			const records = await tx.find(HeartlinkConversationEpoch, { where: { convId, epoch: allowed ? In(allowed.map(e => e.epoch)) : MoreThanOrEqual(Math.max(start, floor)) }, order: { epoch: 'ASC' }, take: limit + 1 });
			const items = records.slice(0, limit).map(epochProjection);
			const rekey = !grant && conversation.roomId && conversation.pendingRekey && records[0]?.epoch === conversation.currentEpoch
				? await this.rekeyContext(tx, conversation.roomId, records[0]) : undefined;
			return { items, currentEpoch: conversation.currentEpoch, headHash: conversation.headHash, accessRev: conversation.accessRev, pendingRekey: conversation.pendingRekey,
				...(rekey && { rekey }),
				hasMore: records.length > limit, cursor: this.keys.pageCursor(scope, String(items.at(-1)?.epoch ?? start - 1)) };
		});
	}

	public async envelopes(userId: string, convId: string, fromEpoch: number, limit: number, cursor?: string, token?: MiAccessToken | null) {
		return this.db.transaction('REPEATABLE READ', async tx => {
			const { floor } = await this.authorize(tx, userId, convId);
			const grant = token && await activeGrant(tx, this.keys.origin, userId, token.id, token.token);
			if (grant) checkAgentScope(grant, this.keys.origin, convId);
			const scope = ['envelopes', grant?.delegationId ?? null, userId, convId, fromEpoch, limit];
			const start = cursor ? Number(this.keys.readCursor(scope, cursor)) + 1 : fromEpoch;
			// The cursor advances by epoch. Multiple grants for that epoch must not hide a newer
			// recipient key, especially after a reset starts inbox numbering again at one.
			const query = tx.createQueryBuilder(HeartlinkKeyEnvelope, 'envelope')
				.where({ convId, recipientKind: grant ? 'agent' : 'account', recipientId: grant?.delegationId ?? userId, epoch: MoreThanOrEqual(Math.max(start, floor)) })
				.distinctOn(['envelope.epoch']).orderBy('envelope.epoch', 'ASC');
			if (!grant) {
				const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
				check(identity, 'upgrade');
				const currentKey = toBase64Url(sha384(binary(tuple(unpack(identity.inboxBundle), 8)[3], 1216)));
				query.leftJoin(HeartlinkDevice, 'issuer', 'issuer.deviceId = envelope.issuerDeviceId')
					.addOrderBy('CASE WHEN envelope."recipientKeyHash" = :currentKey THEN 0 ELSE 1 END', 'ASC')
					.addOrderBy('CASE WHEN envelope.purpose = :direct THEN 0 WHEN issuer."revokedAt" IS NULL THEN 1 ELSE 2 END', 'ASC')
					.setParameters({ currentKey, direct: 'epoch-key' });
			}
			const records = await query.addOrderBy('envelope.keyGen', 'DESC').addOrderBy('envelope.grantId', 'ASC').limit(limit + 1).getMany();
			const items = records.slice(0, limit);
			return { items, hasMore: records.length > limit, cursor: this.keys.pageCursor(scope, String(items.at(-1)?.epoch ?? start - 1)) };
		});
	}

	public async sync(userId: string, convId: string | undefined, cursor: string | undefined, limit: number, token?: MiAccessToken | null) {
		if (!convId) await this.chat.checkChatAvailability(userId, 'read');
		const scope = ['sync', token?.id ?? null, userId, convId ?? null, limit];
		const after = cursor ? this.keys.readCursor(scope, cursor) : '0';
		return this.db.transaction('REPEATABLE READ', async tx => {
			if (convId) await this.authorize(tx, userId, convId);
			const grant = token && await activeGrant(tx, this.keys.origin, userId, token.id, token.token);
			if (grant) { check(convId, 'scope'); checkAgentScope(grant, this.keys.origin, convId); }
			const slotsQuery = tx.createQueryBuilder(HeartlinkSyncSlot, 'slot')
				.innerJoin(HeartlinkConversation, 'conv', 'conv.convId = slot.convId')
				.leftJoin(MiChatRoom, 'room', 'room.id = conv.roomId')
				.leftJoin(MiChatRoomMembership, 'member', 'member.roomId = room.id AND member.userId = slot.userId')
				.leftJoin(HeartlinkConversationEpoch, 'boundary', 'boundary.convId = conv.convId AND boundary.epoch = member.historyFloor')
				.where('slot.userId = :userId AND slot.position > :after', { userId, after })
				.andWhere('(conv.userA = :userId OR conv.userB = :userId OR (room.terminatedAt IS NULL AND (room.ownerId = :userId OR member.historyFloor = 1 OR boundary.convSeq <= slot.convSeq)))')
				.orderBy('slot.position', 'ASC').limit(limit + 1);
			if (convId) slotsQuery.andWhere('conv.convId = :convId', { convId });
			if (grant) slotsQuery.andWhere(qb => 'EXISTS ' + qb.subQuery().select('1').from(HeartlinkKeyEnvelope, 'g')
				.innerJoin(HeartlinkConversationEpoch, 'e', 'e.convId = g.convId AND e.epoch = g.epoch')
				.where('g.convId = slot.convId AND g.recipientKind = :kind AND g.recipientId = :rid AND e.convSeq <= slot.convSeq')
				.andWhere('NOT EXISTS ' + qb.subQuery().select('1').from(HeartlinkConversationEpoch, 'later')
					.where('later.convId = e.convId AND later.epoch > e.epoch AND later.convSeq <= slot.convSeq').getQuery()).getQuery(),
			{ kind: 'agent', rid: grant.delegationId });
			const slots = await slotsQuery.getMany();
			const page = slots.slice(0, limit);
			const where = page.map(slot => ({ convId: slot.convId, convSeq: slot.convSeq }));
			const items = [];
			if (page.length) {
				const messages = await tx.find(MiChatMessage, { where });
				const epochs = await tx.find(HeartlinkConversationEpoch, { where });
				const tombstones = await tx.find(HeartlinkMessageTombstone, { where });
				const barriers = await tx.find(HeartlinkRoomControl, { where });
				const pruned = await tx.find(HeartlinkPrunedSlot, { where });
				for (const slot of page) {
					const atSlot = (entry: { convId: string | null; convSeq: string | null }) => entry.convId === slot.convId && entry.convSeq === slot.convSeq;
					const barrier = barriers.find(atSlot);
					const tombstone = tombstones.find(atSlot);
					const epoch = epochs.find(atSlot);
					const message = messages.find(atSlot);
					if (barrier) items.push({ type: 'control' as const, kind: barrier.kind, convId: slot.convId, convSeq: slot.convSeq, commit: barrier.record, stampBody: barrier.stampBody, serverStamp: barrier.serverStamp });
					else if (tombstone) items.push({ type: 'tombstone' as const, ...tombstone });
					else if (epoch) items.push({ type: 'control' as const, kind: 'epoch', convId: epoch.convId, convSeq: epoch.convSeq,
						commit: epoch.manifest, stampBody: epoch.stampBody, serverStamp: epoch.serverStamp });
					else if (message) items.push({ type: message.kind === 'message' ? 'message' as const : 'control' as const,
						convId: slot.convId, kind: message.kind!, messageId: message.id, convSeq: slot.convSeq,
						wire: message.wire, stampBody: message.stampBody, serverStamp: message.serverStamp });
					else {
						check(pruned.some(atSlot), 'conflict');
						items.push({ type: 'control' as const, kind: 'pruned', convId: slot.convId, convSeq: slot.convSeq });
					}
				}
			}
			return { items, hasMore: slots.length > limit, cursor: this.keys.pageCursor(scope, page.at(-1)?.position ?? after) };
		});
	}
}
