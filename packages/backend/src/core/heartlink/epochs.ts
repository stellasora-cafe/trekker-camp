/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { buildInclusionProof, compareBytes, computeAccessHash, computeDmConvId, computeRoomConvId, computeRosterHash, encodeCbor, fromBase64Url, hashStructure, hybridVerify, sameCbor, sha384, T, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import { In, IsNull, MoreThan } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { HeartlinkAgentDelegation, MiAccessToken, HeartlinkConversation, HeartlinkConversationEpoch, HeartlinkDevice, HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkSyncSlot, MiChatRoom, MiChatRoomMembership } from '@/models/_.js';
import { ApiError } from '@/server/api/error.js';
import { appliesToDm, checkAgentScope } from './agent-access.js';
import type { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { binary, check, errors, integer, lockUsers, pack, pair, sortedUsers, tuple, unpack, zeroHash } from './protocol.js';

// Both subject rows are already locked, so a reader cannot skip a later-committing lower position.
export async function appendSyncSlots(tx: EntityManager, users: string[], convId: string, convSeq: string) {
	for (const userId of users) {
		const prior = await tx.findOne(HeartlinkSyncSlot, { where: { userId }, order: { position: 'DESC' } });
		await tx.insert(HeartlinkSyncSlot, { userId, convId, convSeq, position: String(BigInt(prior?.position ?? '0') + 1n) });
	}
}

export interface CommitInput {
	expectedParent: string;
	expectedAccessRev: number;
	commit: string;
	envelopes: { recipientId: string; envelope: string }[];
	opId: string;
}

export function epochRequestHash(actor: string, input: CommitInput) {
	return toBase64Url(hashStructure([actor, input.expectedAccessRev, input.expectedParent, unpack(input.commit), input.envelopes.map(e => [e.recipientId, e.envelope])]));
}

export async function dmContext(tx: EntityManager, origin: string, actor: string, peer: string) {
	check(actor !== peer);
	const users = sortedUsers([actor, peer]);
	const convId = toBase64Url(computeDmConvId(origin, actor, peer));
	await tx.find(HeartlinkAgentDelegation, { where: { userId: In(users), revokedAt: IsNull() }, select: { delegationId: true },
		order: { userId: 'ASC', delegationId: 'ASC' }, lock: { mode: 'pessimistic_write' } });
	const conversation = await tx.findOne(HeartlinkConversation, { where: { convId }, lock: { mode: 'pessimistic_write' } });
	return loadContext(tx, users, convId, conversation);
}

async function loadContext(tx: EntityManager, users: string[], convId: string, conversation: HeartlinkConversation | null) {
	const identities: HeartlinkIdentity[] = [];
	const devices: HeartlinkDevice[] = [];
	for (const userId of users) {
		const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
		check(identity, 'upgrade');
		identities.push(identity);
		devices.push(...await tx.findBy(HeartlinkDevice, { userId, identityGen: identity.identityGen }));
	}
	const directoryRev: [string, number][] = identities.map(({ userId, directoryRev: rev }) => [userId, rev]);
	const delegated = await tx.findBy(HeartlinkAgentDelegation, { userId: In(users), revokedAt: IsNull(), expiresAt: MoreThan(new Date()) });
	const tokens = await tx.findBy(MiAccessToken, { id: In(delegated.map(g => g.tokenBindingId)) });
	const grants = delegated.filter(g => tokens.some(t => t.id === g.tokenBindingId) && identities.some(i => i.userId === g.userId && i.identityGen === g.identityGen && i.securityRev === g.securityRev));
	return { users, convId, conversation, identities, devices, directoryRev, grants };
}

export type DmContext = Awaited<ReturnType<typeof dmContext>>;

export async function roomContext(tx: EntityManager, origin: string, roomId: string, extra: string[] = []) {
	const before = await tx.findOneBy(MiChatRoom, { id: roomId });
	check(before && !before.terminatedAt, 'denied');
	const snapshot = await tx.findBy(MiChatRoomMembership, { roomId });
	await lockUsers(tx, [before.ownerId, ...snapshot.map(m => m.userId), ...extra]);
	const room = await tx.findOne(MiChatRoom, { where: { id: roomId }, lock: { mode: 'pessimistic_write' } });
	check(room && !room.terminatedAt && room.protocolVersion === 1, 'denied');
	check(room.rosterRev === before.rosterRev, 'conflict');
	const members = await tx.findBy(MiChatRoomMembership, { roomId });
	const users = sortedUsers([room.ownerId, ...members.map(m => m.userId)]);
	const convId = toBase64Url(computeRoomConvId(origin, roomId));
	const conversation = await tx.findOne(HeartlinkConversation, { where: { convId }, lock: { mode: 'pessimistic_write' } });
	return { ...await loadContext(tx, users, convId, conversation), room, members };
}

export type RoomContext = Awaited<ReturnType<typeof roomContext>>;

export function activeDevice(context: DmContext, actor: string, deviceId: Cbor) {
	const device = context.devices.find(d => d.deviceId === deviceId && d.userId === actor && d.kind === 'full' && !d.revokedAt);
	check(device, 'denied');
	const [body] = tuple(unpack(device.ownerCert), 2);
	const cert = tuple(body, 9);
	check(integer(cert[6]) <= Date.now() && Date.now() < integer(cert[7]), 'denied');
	return device;
}

export async function stale(tx: EntityManager, conversation: HeartlinkConversation | null): Promise<never> {
	const head = conversation ? await tx.findOneByOrFail(HeartlinkConversationEpoch, { convId: conversation.convId, epoch: conversation.currentEpoch }) : null;
	throw new ApiError(errors.stale, head && { accessRev: conversation!.accessRev, pendingRekey: conversation!.pendingRekey, epoch: head.epoch, commit: head.manifest, commitHash: head.commitHash, stampBody: head.stampBody, serverStamp: head.serverStamp });
}

export async function commitEpoch(tx: EntityManager, keys: HeartlinkKeyService, context: DmContext, actor: string, input: CommitInput, eventId: string, roomOp?: { context: RoomContext; reason: string; authorization: Cbor }) {
	const { convId, identities, devices, directoryRev } = context;
	const origin = keys.origin;
	const commit = tuple(unpack(input.commit), 4);
	const [header, operation, root, sig] = commit;
	const [id, epoch, parent, rosterRev, reason, revisions, roster, access, keyCommit, deviceId, version] = tuple(header, 11);
	const signingGrant = !roomOp && context.grants.find(g => g.agentDeviceId === deviceId && g.userId === actor);
	if (signingGrant) { check(reason === 'genesis' && !context.conversation, 'scope'); checkAgentScope(signingGrant, origin, convId, true); }
	const device = signingGrant ? { deviceId: signingGrant.agentDeviceId, ownerCert: signingGrant.cert, signPk: pack(tuple(tuple(unpack(signingGrant.cert), 2)[0], 16)[6]) } : activeDevice(context, actor, deviceId);
	const commitHash = toBase64Url(hashStructure(commit));
	const requestHash = epochRequestHash(actor, input);
	const replay = await tx.findOneBy(HeartlinkConversationEpoch, { convId, actorId: actor, opId: input.opId });
	if (replay) {
		check(replay.requestHash === requestHash, 'conflict');
		return { epoch: replay, fresh: false };
	}
	const existing = await tx.findOneBy(HeartlinkConversationEpoch, { convId, epoch: integer(epoch) });
	if (existing) return stale(tx, context.conversation);
	const parentHash = context.conversation?.headHash ?? toBase64Url(zeroHash);
	if (input.expectedParent !== parentHash || toBase64Url(binary(parent, 48)) !== parentHash || epoch !== (context.conversation?.currentEpoch ?? 0) + 1) return stale(tx, context.conversation);
	check(input.expectedAccessRev === (context.conversation?.accessRev ?? 0), 'conflict');
	check(toBase64Url(binary(id, 48)) === convId && rosterRev === (roomOp?.context.room.rosterRev ?? 1) && version === 1 && typeof reason === 'string' && (epoch !== 1 || reason === 'genesis'));
	check(sameCbor(revisions, directoryRev));
	binary(keyCommit, 32);
	binary(operation, 48);
	if (roomOp) check(reason === roomOp.reason && sameCbor(operation, hashStructure(roomOp.authorization)));
	const room = roomOp?.context.room;
	const rosterHash = computeRosterHash(origin, identities.map(i => [i.userId, i.identityGen,
		room ? (room.ownerId === i.userId ? 'owner' : 'member') : 'dm',
		roomOp?.context.members.find(m => m.userId === i.userId)?.historyFloor ?? 1]));
	const accounts = identities.map(i => {
		const bundle = tuple(unpack(i.inboxBundle), 8);
		check(integer(bundle[4]) <= Date.now() && integer(bundle[5]) > Date.now(), 'rekey');
		const rows = devices.filter(d => d.userId === i.userId).map(d => [d.deviceId, hashStructure(unpack(d.ownerCert)), d.revokedAt ? 'revoked' : 'active']);
		return [i.userId, i.identityGen, i.inboxGen, sha384(binary(bundle[3], 1216)), i.securityRev, T(origin, 'device', rows)];
	});
	const grants = room ? [] : context.grants.filter(g => appliesToDm(g, origin, convId));
	const grantRows = grants.map(g => [g.userId, g.delegationId, g.agentDeviceId, hashStructure(unpack(g.cert))]);
	check(sameCbor(roster, rosterHash) && sameCbor(access, computeAccessHash(origin, rosterHash, directoryRev, accounts, grantRows, room?.historyVisibleToNewMembers ?? false, 1)));
	const recipients = [...identities.map((i, n) => ({ kind: 'account', id: i.userId, gen: i.inboxGen, keyHash: accounts[n][3] as Uint8Array })),
		...grants.map(g => ({ kind: 'agent', id: g.delegationId, gen: g.identityGen, keyHash: sha384(binary(tuple(tuple(unpack(g.cert), 2)[0], 16)[7], 1216)) }))];
	check(input.envelopes.length === recipients.length);
	const envelopes = recipients.map(recipient => {
		const encoded = input.envelopes.find(e => e.recipientId === recipient.id);
		check(encoded);
		const envelope = unpack(encoded.envelope);
		const [kem, sealed] = tuple(envelope, 2);
		const [salt, tag, ciphertext] = tuple(sealed, 3);
		binary(salt, 16);
		binary(tag, 32);
		binary(ciphertext, 48);
		return { recipient, keyHash: recipient.keyHash, kem: binary(kem, 1120), sealed, row: [recipient.kind, recipient.id, recipient.gen, hashStructure(envelope)] };
	}).sort((a, b) => compareBytes(encodeCbor(a.row), encodeCbor(b.row)));
	const rows = envelopes.map(e => e.row);
	check(sameCbor(root, T(origin, 'envelopes', rows)) && hybridVerify(origin, 'epoch', [header, operation, root], pair(sig), pair(unpack(device.signPk))));
	const conv = context.conversation ?? tx.create(HeartlinkConversation, { convId, roomId: room?.id ?? null, userA: room ? null : context.users[0], userB: room ? null : context.users[1], minVersion: 1,
		nextConvSeq: '1', lastCreatedAt: '0', lastReceiptHash: toBase64Url(zeroHash), accessRev: 0 });
	const seq = BigInt(conv.nextConvSeq);
	const time = Math.max(Date.now(), Number(conv.lastCreatedAt));
	const body = [origin, id, eventId, seq, 'epoch', null, actor, deviceId, time, null, null, hashStructure(commit), hashStructure(commit),
		directoryRev, hashStructure([accounts, device.ownerCert]), fromBase64Url(conv.lastReceiptHash), keys.stampKeyId];
	const signature = keys.signControl(body);
	const record = tx.create(HeartlinkConversationEpoch, { convId, epoch: integer(epoch), actorId: actor, opId: input.opId, requestHash, parentHash, commitHash, manifest: input.commit,
		signatures: pack(sig), membershipAuth: pack([accounts, rows, identities.map(i => [i.userId, i.identityGen, i.ktRef]), ...(roomOp ? [roomOp.authorization] : [])]), directoryRev,
		accessHash: toBase64Url(binary(access, 48)), envelopeRoot: toBase64Url(binary(root, 32)), convSeq: String(seq), stampBody: pack(body), serverStamp: pack(signature) });
	await tx.insert(HeartlinkConversationEpoch, record);
	for (const [index, e] of envelopes.entries()) {
		await tx.insert(HeartlinkKeyEnvelope, { convId, epoch: integer(epoch), recipientKind: e.recipient.kind, recipientId: e.recipient.id,
			keyGen: e.recipient.gen, purpose: 'epoch-key', grantId: e.recipient.kind === 'agent' ? e.recipient.id : '0', issuerDeviceId: device.deviceId, recipientKeyHash: toBase64Url(e.keyHash),
			kemCt: toBase64Url(e.kem), sealedKey: pack(e.sealed), proof: pack(['envelopes', rows.length, index, e.row, buildInclusionProof(origin, 'envelopes', rows, index)]), grantSig: pack(sig) });
	}
	Object.assign(conv, { headHash: commitHash, currentEpoch: epoch, nextConvSeq: String(seq + 1n), lastCreatedAt: String(time),
		lastReceiptHash: toBase64Url(hashStructure([body, signature])), accessRev: conv.accessRev + 1, pendingRekey: false });
	context.conversation = await tx.save(conv);
	if (room) await tx.update(MiChatRoom, room.id, { currentEpoch: integer(epoch) });
	await appendSyncSlots(tx, context.users, convId, record.convSeq);
	return { epoch: record, fresh: true };
}
