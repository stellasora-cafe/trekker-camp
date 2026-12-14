/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import * as hl from '@trekker-camp/heartlink-crypto';
import { signedDmRequest } from '../heartlink-fixtures.js';
import { loadConfig } from '@/config.js';
import { entities } from '@/postgres.js';
import { HeartlinkAbuseCase, HeartlinkCaseHold, HeartlinkBlob, HeartlinkConversation, HeartlinkDevice, HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkMessageTombstone, MiAccessToken, MiDriveFile, MiChatMessage, MiChatRoom, MiChatRoomInvitation, MiChatRoomMembership, MiMuting, MiUser } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import { ChatService } from '@/core/ChatService.js';
import { QueryService } from '@/core/QueryService.js';
import { encryptRoomTextAtRest } from '@/core/heartlink/room-at-rest.js';
import { HeartlinkKeyService } from '@/core/heartlink/HeartlinkKeyService.js';
import { HeartlinkRetentionService } from '@/core/heartlink/HeartlinkRetentionService.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { HeartlinkRoomService } from '@/core/heartlink/HeartlinkRoomService.js';
import { HeartlinkFileService } from '@/core/heartlink/HeartlinkFileService.js';
import { ApiCallService, resolveApiEndpoint } from '@/server/api/ApiCallService.js';
import RoomTimeline from '@/server/api/endpoints/chat/messages/room-timeline.js';
import Download, { meta as downloadMeta, paramDef as downloadParams } from '@/server/api/endpoints/heartlink/files/download.js';
import { ChatEntityService } from '@/core/entities/ChatEntityService.js';
import type { RoleService } from '@/core/RoleService.js';
import type { IdService } from '@/core/IdService.js';
import type { GlobalEventService } from '@/core/GlobalEventService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { pack, sortedUsers, unpack, zeroHash } from '@/core/heartlink/protocol.js';

const config = loadConfig();
const origin = 'https://test.heartlink.example';
const schema = 'heartlink_rooms_' + randomUUID().replaceAll('-', '');
const options = { type: 'postgres' as const, host: config.db.host, port: config.db.port, database: config.db.db, username: config.db.user, password: config.db.pass };
const admin = new DataSource(options);
const db = new DataSource({ ...options, schema, extra: { options: '-c search_path=' + schema + ',public' }, entities, synchronize: true });
const ids = { gen: () => randomUUID().replaceAll('-', '') } as IdService;
const keys = new HeartlinkKeyService({ ...config, url: origin });
const events = { publishMainStream: vi.fn(), publishChatRoomStream: vi.fn() } as unknown as GlobalEventService;
const roles = { isModerator: async (u: { id: string }) => u.id === 'moderator', getUserPolicies: async () => ({ driveCapacityMb: 2, maxFileSizeMb: 2, rateLimitFactor: 0 }) } as unknown as RoleService;
const chat = Object.assign(Object.create(ChatService.prototype), {
	config: { ...config, url: origin }, globalEventService: events, userEntityService: { pack: async (id: string) => ({ id }) },
	mutingsRepository: db.getRepository(MiMuting), chatMessagesRepository: db.getRepository(MiChatMessage), chatRoomsRepository: db.getRepository(MiChatRoom),
	chatRoomInvitationsRepository: db.getRepository(MiChatRoomInvitation),
	chatRoomMembershipsRepository: db.getRepository(MiChatRoomMembership), queryService: Object.create(QueryService.prototype),
}) as ChatService;
Object.defineProperties(chat, { checkDmPermission: { value: vi.fn() }, checkRoomInvitationBlocks: { value: vi.fn() }, notifyRoomInvitation: { value: vi.fn() }, checkChatAvailability: { value: vi.fn() }, publishDm: { value: vi.fn() }, publishEncryptedRoom: { value: vi.fn() } });
const rooms = new HeartlinkRoomService(db, keys, ids, chat, events, roles);
const dm = new HeartlinkDmService(db, keys, ids, chat, events, new HeartlinkRetentionService(db, chat));
let files: HeartlinkFileService;
let storage: string;

async function account(userId: string) {
	const ik = hl.generateHybridSignKeyPair();
	const dk = hl.generateHybridSignKeyPair();
	const inbox = hl.xwingKeyGen();
	const deviceId = userId + '-device';
	const now = Date.now();
	const bundle = [userId, 1, 1, inbox.publicKey, now - 1000, now + 600000, 1] as const;
	const body = [userId, 1, deviceId, 'full', dk.publicKey, inbox.publicKey, now - 1000, now + 600000, 1] as const;
	const certificate = [body, hl.hybridSign(origin, 'device', body, ik.secretKey)] as const;
	await db.manager.insert(MiUser, { id: userId, username: userId, usernameLower: userId });
	await db.manager.insert(HeartlinkIdentity, { userId, status: 'active', opaqueAccountId: userId, identityGen: 1, ik: pack(ik.publicKey), inboxGen: 1,
		inboxBundle: pack([...bundle, hl.hybridSign(origin, 'inbox', bundle, ik.secretKey)]), directoryRev: 1, securityRev: 1, ktRef: 'ref-' + userId });
	await db.manager.insert(HeartlinkDevice, { userId, deviceId, identityGen: 1, kind: 'full', signPk: pack(dk.publicKey), kemPk: pack(inbox.publicKey), ownerCert: pack(certificate), createdAt: new Date() });
	return { userId, ik, dk, inbox, deviceId, certificate };
}

type Account = Awaited<ReturnType<typeof account>>;
const accounts = new Map<string, Account>();
let owner: Account;
let bob: Account;
let carol: Account;

function sign(actor: Account, label: string, body: hl.Cbor) {
	return pack([body, actor.deviceId, hl.hybridSign(origin, label, body, actor.dk.secretKey)]);
}

async function epoch(roomId: string, actor: Account, reason: string, authorization: hl.Cbor, floors: Record<string, number>, rosterRev: number, policy = true, dmPeer?: string, ek = hl.randomBytes(32)) {
	const id = dmPeer ? hl.computeDmConvId(origin, actor.userId, dmPeer) : hl.computeRoomConvId(origin, roomId);
	const conv = await db.manager.findOneBy(HeartlinkConversation, { convId: hl.toBase64Url(id) });
	const number = (conv?.currentEpoch ?? 0) + 1;
	const parent = conv ? hl.fromBase64Url(conv.headHash) : zeroHash;
	const users = sortedUsers(Object.keys(floors)).map(userId => accounts.get(userId)!);
	const roster = hl.computeRosterHash(origin, users.map(u => [u.userId, 1, dmPeer ? 'dm' : u === owner ? 'owner' : 'member', floors[u.userId]]));
	const dir = users.map(u => [u.userId, 1] as const);
	const leaves = users.map(u => [u.userId, 1, 1, hl.sha384(u.inbox.publicKey), 1, hl.T(origin, 'device', [[u.deviceId, hl.hashStructure(u.certificate), 'active']])]);
	const access = hl.computeAccessHash(origin, roster, dir, leaves, [], policy, 1);
	const header: hl.EpochHeader = [id, number, parent, rosterRev, reason, dir, roster, access, hl.computeEpochCommit(ek, origin, id, number, parent, roster, access), actor.deviceId, 1];
	const envelopes = await Promise.all(users.map(u => hl.wrapKey(origin, u.inbox.publicKey, ek, ['epoch-key', hl.hashStructure(header), 'account', u.userId, 1])));
	const rows = users.map((u, i) => ['account', u.userId, 1, hl.hashStructure(envelopes[i])]);
	const commit = hl.buildEpochCommit(origin, header, hl.hashStructure(authorization), rows, actor.dk.secretKey);
	return { id, ek, number, head: hl.hashStructure(commit), input: { opId: randomUUID(), expectedParent: hl.toBase64Url(parent), expectedAccessRev: conv?.accessRev ?? 0,
		commit: pack(commit), envelopes: users.map((u, i) => ({ recipientId: u.userId, envelope: pack(envelopes[i]) })) } };
}

type Epoch = Awaited<ReturnType<typeof epoch>>;

async function createRoom() {
	const reservation = await rooms.reserve(owner.userId);
	const roomId = reservation.roomId;
	const ek = hl.randomBytes(32);
	const metaKey = hl.hkdfSha256(ek, origin, 'room-meta', [roomId, 1], 32);
	const cipher = await hl.seal(metaKey, origin, [roomId, 1], hl.encodeCbor(['Room', 'Description']));
	const metadataRecord = sign(owner, 'room-meta', [roomId, 1, 1, hl.hashStructure(cipher)]);
	const genesis = await epoch(roomId, owner, 'genesis', [roomId, true, unpack(metadataRecord)], { owner: 1 }, 1, true, undefined, ek);
	const input = { ...reservation, metadataCiphertext: pack(cipher), metadataRecord, initialCommit: genesis.input };
	const room = await rooms.create(owner.userId, input);
	expect((await rooms.create(owner.userId, input)).id).toBe(room.id);
	expect(hl.decodeCbor(await hl.open(metaKey, origin, [roomId, 1], unpack(room.metadataCiphertext!) as hl.Sealed))).toEqual(['Room', 'Description']);
	return { roomId, genesis, room, convId: hl.toBase64Url(genesis.id) };
}

async function joinRoom(roomId: string, actor: Account) {
	const room = await db.manager.findOneByOrFail(MiChatRoom, { id: roomId });
	const inviteId = ids.gen();
	const invitation = sign(owner, 'room-invite', [roomId, inviteId, actor.userId, 1, hl.hashStructure(actor.ik.publicKey), 1, room.policyRev,
		Date.now() + 60000, hl.randomBytes(16), null, null]);
	await rooms.invite(owner.userId, { roomId, record: invitation, userId: actor.userId });
	const ctx = await rooms.joinContext(actor.userId, roomId, inviteId);
	const record = sign(actor, 'room-accept', [roomId, inviteId, actor.userId, hl.hashStructure(unpack(ctx.signedInvite)), hl.fromBase64Url(ctx.head.commitHash), ctx.rosterRev, ctx.policyRev]);
	const floors = Object.fromEntries(ctx.bundles.map(b => [b.userId, b.historyFloor]));
	floors[actor.userId] = ctx.historyVisibleToNewMembers ? 1 : ctx.head.epoch + 1;
	const next = await epoch(roomId, actor, 'join', [unpack(invitation), unpack(record)], floors, ctx.rosterRev + 1, ctx.historyVisibleToNewMembers);
	const input = { roomId, record, inviteId, epochCommit: next.input };
	const receipt = await rooms.join(actor.userId, input);
	expect((await rooms.join(actor.userId, input)).convSeq).toBe(receipt.convSeq);
	return { receipt, next };
}

async function message(roomId: string, head: Epoch, sender: Account, descriptor?: hl.AttachmentDescriptor, cap?: hl.FileCapability) {
	const wire = await hl.encryptMessageWire(origin, head.ek, [1, 1, head.id, head.number, head.head, 'message', null, sender.userId, sender.deviceId, null,
		hl.randomBytes(16), 0, null, null], [['test', null], descriptor ? [descriptor] : [], null], cap ? [cap] : [], sender.dk.secretKey);
	return dm.send(sender.userId, roomId, { wire: pack(wire), expectedEpochHash: hl.toBase64Url(head.head) }, 'message', null, true);
}

async function download(actor: string, params: { convId: string; blobId: string; index: number }) {
	const server = Fastify();
	const authenticate = { authenticate: async () => [{ id: actor }, null, null] };
	const telemetry = { startSpan: async (_name: string, run: () => Promise<unknown>) => run() };
	const api = new ApiCallService({} as never, { enableIpLogging: false } as never, config, {} as never, authenticate as never, {} as never, roles,
		{ logger: {} } as never, telemetry as never, {} as never);
	const endpoint = resolveApiEndpoint({ name: 'heartlink/files/download', meta: downloadMeta, params: downloadParams, exec: new Download(files).exec });
	try {
		server.post<{ Body: Record<string, unknown>; Querystring: Record<string, unknown> }>('/api/heartlink/files/download', (req, reply) => api.handleRequest(endpoint, req, reply));
		return await server.inject({ method: 'POST', url: '/api/heartlink/files/download', payload: params, headers: { authorization: 'Bearer test-token' } });
	} finally {
		await server.close();
		api.onApplicationShutdown();
	}
}

describe('Heartlink Stage 2', () => {
	beforeAll(async () => {
		await admin.initialize();
		await admin.query(`CREATE SCHEMA "${schema}"`);
		await db.initialize();
		for (const userId of ['owner', 'bob', 'carol', 'moderator']) accounts.set(userId, await account(userId));
		owner = accounts.get('owner')!;
		bob = accounts.get('bob')!;
		carol = accounts.get('carol')!;
		storage = await mkdtemp(join(tmpdir(), 'heartlink-unit-'));
		files = new HeartlinkFileService(db, { ...config, rootDir: storage }, chat, roles, Object.assign(Object.create(DriveFileEntityService.prototype), { driveFilesRepository: db.getRepository(MiDriveFile) }));
	});

	afterAll(async () => {
		if (db.isInitialized) await db.destroy();
		if (admin.isInitialized) {
			await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
			await admin.destroy();
		}
		if (storage) await rm(storage, { recursive: true, force: true });
	});

	it('creates owner-only genesis and lets an offline invitee commit the join and receive historical keys', async () => {
		const { roomId, room, genesis, convId } = await createRoom();
		expect(room).toMatchObject({ name: '', description: '', metaRev: 1, currentEpoch: 1, historyVisibleToNewMembers: true });
		expect(await db.manager.countBy(MiChatRoomMembership, { roomId })).toBe(0);
		expect((await dm.envelopes('owner', convId, 1, 100)).items).toHaveLength(1);
		const beforeJoin = await message(roomId, genesis, owner);
		const { receipt } = await joinRoom(roomId, bob);
		const beforeGrant = await dm.sync('bob', convId, undefined, 100);
		expect(beforeGrant.items.some(i => i.type === 'message')).toBe(false);
		const packer = Object.assign(Object.create(ChatEntityService.prototype), {
			chatRoomMembershipsRepository: db.getRepository(MiChatRoomMembership),
			chatRoomInvitationsRepository: db.getRepository(MiChatRoomInvitation),
			idService: { parse: () => ({ date: new Date() }) }, userEntityService: { pack: async () => ({ id: 'owner' }) },
		}) as ChatEntityService;
		expect((await packer.packRoom(room, { id: 'bob' })).invitationExists).toBe(false);
		await expect(rooms.pendingHistory('bob', roomId)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		expect(await rooms.pendingHistory('owner', roomId)).toEqual({ items: [{ userId: 'bob', joinedEpoch: 2, epoch: 1 }], refreshMetadata: false });
		const receiptHash = hl.hashStructure([unpack(receipt.stampBody!), unpack(receipt.serverStamp!)]);
		const wrapped = await hl.wrapKey(origin, bob.inbox.publicKey, genesis.ek, ['history', roomId, receiptHash, 1]);
		const root = hl.T(origin, 'envelopes', [['account', 'bob', 1, hl.hashStructure(wrapped)]]);
		const input = { roomId, userId: 'bob', epoch: 1, joinReceiptHash: hl.toBase64Url(receiptHash), envelope: pack(wrapped), grantId: randomUUID(),
			record: sign(owner, 'history-grant', [roomId, 1, 'bob', receiptHash, 1, 1, root]) };
		// A previous identity also used inbox generation one. Its grant cannot block a new invitation.
		const old = await db.manager.findOneByOrFail(HeartlinkKeyEnvelope, { convId, epoch: 1, recipientId: 'owner' });
		await db.manager.insert(HeartlinkKeyEnvelope, { ...old, recipientId: 'bob', purpose: 'history', grantId: '0' });
		expect((await rooms.pendingHistory('owner', roomId)).items).toHaveLength(1);
		await rooms.grant('owner', input);
		await rooms.grant('owner', input);
		const afterGrant = await dm.sync('bob', convId, beforeGrant.cursor, 100);
		expect(afterGrant.items).toMatchObject([{ type: 'message', messageId: beforeJoin.id, wire: beforeJoin.wire }]);
		expect((await rooms.pendingHistory('owner', roomId)).items).toEqual([]);
		const envs = (await dm.envelopes('bob', convId, 1, 100)).items;
		expect(envs.map(e => e.epoch)).toEqual([1, 2]);
		const first = await dm.envelopes('bob', convId, 1, 1);
		expect(first.items[0].grantId).toBe(input.grantId);
		expect((await dm.envelopes('bob', convId, 1, 1, first.cursor)).items[0].epoch).toBe(2);
		expect(await hl.unwrapKey(origin, bob.inbox.secretKey, bob.inbox.publicKey, [hl.fromBase64Url(envs[0].kemCt), unpack(envs[0].sealedKey) as hl.Sealed],
			['history', roomId, receiptHash, 1])).toEqual(genesis.ek);
		expect(events.publishMainStream).toHaveBeenCalledWith('bob', 'heartlinkEpochCommitted', { convId });
	});

	it('lets the latest private-history member rekey without leaking the pre-join epochs', async () => {
		const { roomId, convId } = await createRoom();
		await rooms.update('owner', { roomId, historyVisibleToNewMembers: false, policyRecord: sign(owner, 'room-policy', [roomId, 2, false]) });
		await joinRoom(roomId, bob);
		const { next } = await joinRoom(roomId, carol);
		const opId = ids.gen();
		const record = sign(bob, 'room-leave', [roomId, 'bob', next.head, 3, opId]);
		await rooms.remove('bob', { roomId, userId: 'bob', opId, record }, false);
		const page = await dm.epochs('carol', convId, 1, 100);
		expect(page.items.map(e => e.epoch)).toEqual([3]);
		expect(page.rekey?.floors).toContainEqual({ userId: 'bob', historyFloor: 2 });
		expect(page.rekey?.floors).toContainEqual({ userId: 'carol', historyFloor: 3 });
		expect(page.rekey?.removals.map(r => r.record)).toEqual([record]);
		await expect(dm.epochs('bob', convId, 3, 1)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		const updated = await epoch(roomId, carol, 'rekey', [unpack(record)], { owner: 1, carol: 3 }, 4, false);
		await rooms.rekey('carol', roomId, updated.input);
		expect((await dm.epochs('carol', convId, 1, 100)).items.map(e => e.epoch)).toEqual([3, 4]);
	});

	it('finds older server-encrypted messages in room and global searches without leaking to non-members', async () => {
		const roomId = ids.gen();
		await db.manager.insert(MiChatRoom, { id: roomId, ownerId: 'owner', name: 'managed', description: '' });
		const encrypted = encryptRoomTextAtRest(origin, roomId, 'A very old MATCH');
		await db.manager.insert(MiChatMessage, Array.from({ length: 501 }, (_, i) => ({
			id: 'older' + String(i).padStart(4, '0'), fromUserId: 'owner', toRoomId: roomId, text: i === 0 ? encrypted : 'other',
		})));
		for (const params of [{ roomId }, {}]) {
			const result = await chat.searchMessages('owner', 'old match', 1, params);
			expect(result.map(m => m.id)).toEqual(['older0000']);
			expect(result[0].text).toBe(encrypted);
			expect(await chat.searchMessages('bob', 'old match', 1, params)).toEqual([]);
		}
		expect(await chat.searchMessages('owner', 'hl-srv-v1:', 1, {})).toEqual([]);
	});

	it('keeps simultaneous room reactions and broadcasts only actual changes', async () => {
		const roomId = ids.gen();
		const id = ids.gen();
		await db.manager.insert(MiChatRoom, { id: roomId, ownerId: 'owner', name: 'reactions', description: '' });
		await db.manager.insert(MiChatRoomMembership, { id: ids.gen(), roomId, userId: 'bob' });
		await db.manager.insert(MiChatMessage, { id, fromUserId: 'owner', toRoomId: roomId, text: 'message' });
		const message = await db.manager.findOneByOrFail(MiChatMessage, { id });
		vi.mocked(events.publishChatRoomStream).mockClear();
		await Promise.all(['owner', 'bob', 'bob'].map(userId => chat.reactToRoomMessage({ id: userId }, message, '👍')));
		expect((await db.manager.findOneByOrFail(MiChatMessage, { id })).reactions.sort()).toEqual(['bob/👍', 'owner/👍']);
		await Promise.all([1, 2].map(() => chat.unreactToRoomMessage({ id: 'bob' }, message, '👍')));
		expect((await db.manager.findOneByOrFail(MiChatMessage, { id })).reactions).toEqual(['owner/👍']);
		expect(events.publishChatRoomStream).toHaveBeenCalledTimes(3);
		await expect(chat.reactToRoomMessage({ id: 'carol' }, message, '👍')).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
	});

	it('upgrades the complete legacy roster in place and preserves its v0 history', async () => {
		const roomId = ids.gen();
		await db.manager.insert(MiChatRoom, { id: roomId, ownerId: 'owner', name: 'before', description: 'old room' });
		await db.manager.insert(MiChatRoomMembership, { id: ids.gen(), roomId, userId: 'bob' });
		await db.manager.insert(MiChatMessage, { id: ids.gen(), fromUserId: 'bob', toRoomId: roomId, text: 'legacy' });
		const cipher = await hl.seal(hl.randomBytes(32), origin, [roomId, 1], new Uint8Array([1]));
		const metadataRecord = sign(owner, 'room-meta', [roomId, 1, 1, hl.hashStructure(cipher)]);
		const authorization = [roomId, true, unpack(metadataRecord), sortedUsers(['owner', 'bob'])];
		const genesis = await epoch(roomId, owner, 'genesis', authorization, { owner: 1, bob: 1 }, 1);
		const input = { roomId, initialCommit: genesis.input, metadataRecord, metadataCiphertext: pack(cipher) };
		await expect(rooms.upgrade('owner', { ...input, initialCommit: { ...genesis.input, envelopes: genesis.input.envelopes.slice(0, 1) } })).rejects.toBeDefined();
		expect((await db.manager.findOneByOrFail(MiChatRoom, { id: roomId })).name).toBe('before');
		expect(await rooms.upgrade('owner', input)).toMatchObject({ currentEpoch: 1, protocolVersion: 1, name: '', description: '' });
		expect(await chat.searchMessages('bob', 'legacy', 5, { roomId })).toHaveLength(1);
	});

	it('rejects an expired invitee bundle without consuming the invitation, and rejects revoked invitations', async () => {
		const { roomId, room } = await createRoom();
		const inviteId = ids.gen();
		const record = sign(owner, 'room-invite', [roomId, inviteId, 'bob', 1, hl.hashStructure(bob.ik.publicKey), 1, 1,
			Date.now() + 60000, hl.randomBytes(16), null, null]);
		await rooms.invite('owner', { roomId, record, userId: 'bob' });
		expect(await chat.hasPermissionToViewRoomInfo('bob', room)).toBe(true);
		expect(await chat.hasPermissionToViewRoomTimeline('bob', room)).toBe(false);
		expect(await chat.hasPermissionToViewRoomInfo('carol', room)).toBe(false);
		expect(await chat.hasPermissionToViewRoomInfo('moderator', room)).toBe(false);
		const invitation = await db.manager.findOneByOrFail(MiChatRoomInvitation, { id: inviteId });
		await db.manager.update(MiChatRoomInvitation, inviteId, { expiresAt: new Date(Date.now() - 1000) });
		expect(await chat.hasPermissionToViewRoomInfo('bob', room)).toBe(false);
		await db.manager.update(MiChatRoomInvitation, inviteId, { expiresAt: invitation.expiresAt });
		const identity = await db.manager.findOneByOrFail(HeartlinkIdentity, { userId: 'bob' });
		const bundle = [...(unpack(identity.inboxBundle) as hl.Cbor[])];
		bundle[5] = Date.now() - 1000;
		await db.manager.update(HeartlinkIdentity, { userId: 'bob' }, { inboxBundle: pack(bundle) });
		try {
			await expect(rooms.joinContext('bob', roomId, inviteId)).rejects.toMatchObject({ code: 'REKEY_REQUIRED' });
		} finally {
			await db.manager.update(HeartlinkIdentity, { userId: 'bob' }, { inboxBundle: identity.inboxBundle });
		}
		expect((await rooms.joinContext('bob', roomId, inviteId)).signedInvite).toBe(record);
		await rooms.revoke('owner', roomId, inviteId);
		expect(await chat.hasPermissionToViewRoomInfo('bob', room)).toBe(false);
		await expect(rooms.joinContext('bob', roomId, inviteId)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
	});

	it('reclaims expired staged ciphertext and enforces projected quota before accepting parts', async () => {
		const { convId } = await createRoom();
		const upload = { convId, blobId: hl.toBase64Url(hl.randomBytes(16)), streamKind: 'original', expectedParts: 8, expectedBytes: 8 * (hl.CHUNK_SIZE + 73) };
		await expect(files.begin('owner', upload)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await expect(files.begin('owner', { ...upload, expectedBytes: 800 })).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
		await files.begin('owner', { ...upload, expectedParts: 1, expectedBytes: 69 });
		await files.purge(new Date(Date.now() + 2 * 86400000));
		expect(await db.manager.existsBy(HeartlinkBlob, { blobId: upload.blobId })).toBe(false);
	});

	it('binds streamed ciphertext to the signed message, applies subsequent join floors across every read and closes downloads on termination', async () => {
		const { roomId, genesis, convId } = await createRoom();
		const cap = hl.generateFileCapability();
		const frames: Uint8Array[] = [];
		const plain = new Uint8Array(hl.CHUNK_SIZE + 20);
		const { manifest, fileHash } = await hl.encryptAttachment(origin, cap, 'original', plain.length, [plain], frame => { frames.push(frame); });
		const upload = { convId, blobId: hl.toBase64Url(cap[0]) };
		await files.begin('owner', { ...upload, expectedParts: frames.length, expectedBytes: frames.reduce((n, x) => n + x.length, 0), streamKind: 'original' });
		const part = { ...upload, index: 0, ciphertext: hl.toBase64Url(frames[0]) };
		await files.putPart('owner', part);
		await files.putPart('owner', part);
		await expect(files.putPart('owner', { ...part, ciphertext: hl.toBase64Url(frames[0].map(x => x ^ 1)) })).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		await expect(files.putPart('bob', part)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await expect(files.finish('owner', { ...upload, manifest: pack(manifest) })).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		await files.putPart('owner', { ...upload, index: 1, ciphertext: hl.toBase64Url(frames[1]) });
		expect((await files.finish('owner', { ...upload, manifest: pack(manifest) })).cipherManifestHash).toBe(hl.toBase64Url(hl.hashStructure(manifest)));
		await expect(files.get('owner', upload)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		const msg = await message(roomId, genesis, owner, [manifest, fileHash, null], cap);
		expect((await db.manager.findOneByOrFail(HeartlinkBlob, upload)).messageId).toBe(msg.id);
		const response = await download('owner', { ...upload, index: 1 });
		expect(response.statusCode).toBe(200);
		expect(response.headers['cache-control']).toBe('no-store');
		expect(response.headers['content-type']).toBe('application/octet-stream');
		expect(response.rawPayload).toEqual(Buffer.from(frames[1]));
		await joinRoom(roomId, bob);
		await db.manager.insert(MiChatMessage, { id: ids.gen(), fromUserId: 'owner', toRoomId: roomId, text: 'old searchable phrase' });
		await rooms.update('owner', { roomId, historyVisibleToNewMembers: false, policyRecord: sign(owner, 'room-policy', [roomId, 2, false]) });
		const { next } = await joinRoom(roomId, carol);
		expect(await db.manager.findOneByOrFail(MiChatRoomMembership, { roomId, userId: 'carol' })).toMatchObject({ historyFloor: 3, joinedEpoch: 3 });
		expect(await rooms.pendingHistory('owner', roomId)).toEqual({ items: [{ userId: 'bob', joinedEpoch: 2, epoch: 1 }], refreshMetadata: true });
		expect((await dm.epochs('carol', convId, 1, 100)).items.map(e => e.epoch)).toEqual([3]);
		expect(await chat.roomTimeline('carol', roomId, 20)).toEqual([]);
		expect(await chat.canReadRoomMessage('carol', msg.id)).toBe(false);
		expect(await chat.searchMessages('carol', 'searchable', 20, {})).toEqual([]);
		expect(await chat.searchMessages('bob', 'searchable', 20, { roomId })).toHaveLength(1);
		expect((await chat.roomTimeline('bob', roomId, 20)).length).toBe(2);
		await expect(files.get('carol', upload, 0)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		expect(await chat.userHistory('owner', 10, false, true)).toEqual([]);
		expect((await files.get('bob', upload, 0)).ciphertext).toBe(part.ciphertext);
		await message(roomId, next, carol);
		const kickId = ids.gen();
		await rooms.remove('owner', { roomId, userId: 'bob', opId: kickId, record: sign(owner, 'room-kick', [roomId, 'bob', next.head, 3, kickId]) }, true);
		await expect(files.get('bob', upload, 0)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await rooms.terminate('moderator', { roomId, authority: 'moderation', expectedRev: 4, expectedParent: hl.toBase64Url(next.head), opId: ids.gen() });
		await expect(files.get('owner', upload, 0)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await expect(dm.epochs('carol', convId, 1, 100)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
	});

	it('keeps room unread state when a read:chat application reads the timeline', async () => {
		const roomId = ids.gen();
		const messageId = ids.gen();
		const user = await db.manager.findOneByOrFail(MiUser, { id: owner.userId }) as MiLocalUser;
		await db.manager.insert(MiChatRoom, { id: roomId, ownerId: user.id, name: 'Room' });
		await db.manager.insert(MiChatMessage, { id: messageId, fromUserId: bob.userId, toRoomId: roomId, text: 'Room message' });
		const token = db.manager.create(MiAccessToken, { userId: user.id, permission: ['read:chat'] });
		const packer = { packMessagesLiteForRoom: (rows: MiChatMessage[]) => rows.map(row => ({ id: row.id })) } as unknown as ChatEntityService;
		const endpoint = new RoomTimeline(packer, chat, ids);
		const markRead = vi.spyOn(chat, 'readRoomChatMessage').mockResolvedValue(undefined);
		try {
			await expect(endpoint.exec({ roomId }, user, token)).resolves.toEqual([{ id: messageId }]);
			expect(markRead).not.toHaveBeenCalled();
			await expect(endpoint.exec({ roomId }, user, null)).resolves.toEqual([{ id: messageId }]);
			expect(markRead).toHaveBeenCalledExactlyOnceWith(user.id, roomId);
		} finally {
			markRead.mockRestore();
		}
	});

	it('separates incoming requests and accepts only one initiator in simultaneous first contact', async () => {
		const results = await Promise.allSettled([
			dm.sendRequest('carol', signedDmRequest(origin, carol, 'bob')),
			dm.sendRequest('bob', signedDmRequest(origin, bob, 'carol')),
		]);
		expect(results.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'UPGRADE_REQUIRED' } }]);
		const message = results.find(r => r.status === 'fulfilled')!.value;
		const recipient = message.toUserId!;
		expect(await chat.userHistory(recipient, 10, false, true)).toMatchObject([{ id: message.id }]);
		expect(await chat.userHistory(recipient, 10, false, false)).toEqual([]);
		expect(await chat.userHistory(message.fromUserId, 10, false, false)).toMatchObject([{ id: message.id }]);
		expect(await chat.userHistory(recipient, 10, false, true, message.id)).toEqual([]);
		expect(await chat.searchMessages(recipient, 'hello', 10, { userId: message.fromUserId })).toMatchObject([{ id: message.id }]);
		expect(await chat.searchMessages('moderator', 'hello', 10, { userId: message.fromUserId })).toEqual([]);
	});

	it('purges an undisclosed encrypted attachment while its message tombstone is held', async () => {
		const genesis = await epoch('', owner, 'genesis', [], { owner: 1, bob: 1 }, 1, false, 'bob');
		await dm.sendRequest('bob', signedDmRequest(origin, bob, 'owner'));
		await dm.commit('owner', 'bob', genesis.input);
		expect(await dm.status('owner', 'bob')).toEqual({ mode: 'reply' });
		expect(await dm.status('bob', 'owner')).toEqual({ mode: 'request' });
		expect(await chat.userHistory('owner', 10, false, true)).toHaveLength(1);
		await dm.sendRequest('bob', signedDmRequest(origin, bob, 'owner', 'Still waiting for the attachment'));
		await expect(dm.commit('bob', 'owner', genesis.input)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		const convId = hl.toBase64Url(genesis.id);
		const cap = hl.generateFileCapability();
		const frames: Uint8Array[] = [];
		const { manifest, fileHash } = await hl.encryptAttachment(origin, cap, 'thumbnail', 0, [], frame => { frames.push(frame); });
		const upload = { convId, blobId: hl.toBase64Url(cap[0]) };
		await files.begin('owner', { ...upload, expectedParts: 1, expectedBytes: frames[0].length, streamKind: 'thumbnail' });
		await files.putPart('owner', { ...upload, index: 0, ciphertext: hl.toBase64Url(frames[0]) });
		await files.finish('owner', { ...upload, manifest: pack(manifest) });
		const send = await hl.encryptMessageWire(origin, genesis.ek, [1, 1, genesis.id, 1, genesis.head, 'message', null, 'owner', owner.deviceId, null, hl.randomBytes(16), 0, null, null],
			[['file', null], [[manifest, fileHash, null]], null], [cap], owner.dk.secretKey);
		const expectedEpochHash = hl.toBase64Url(genesis.head);
		const sent = await dm.send('owner', 'bob', { wire: pack(send), expectedEpochHash }, 'message', null);
		expect((await files.get('bob', upload, 0)).ciphertext).toBe(hl.toBase64Url(frames[0]));
		const blob = await db.manager.findOneByOrFail(HeartlinkBlob, upload);
		await db.manager.insert(HeartlinkAbuseCase, { reportId: 'case', convId, reporterSubject: 'owner', respondentSubject: 'bob',
			accessSnapshot: {}, caseKeyId: 'k', createdAt: new Date() });
		await db.manager.insert(HeartlinkCaseHold, { reportId: 'case', convId, convSeq: sent.convSeq!, historicalAuth: sent.stampBody!, active: true });
		const del = await hl.encryptMessageWire(origin, genesis.ek, [1, 1, genesis.id, 1, genesis.head, 'delete', sent.id, 'owner', owner.deviceId, null,
			hl.randomBytes(16), 1, hl.computeWireHash(send), null], [[null, null], [], null], [], owner.dk.secretKey);
		await dm.control('owner', sent.id, { wire: pack(del), expectedEpochHash }, 'delete');
		await files.purge(new Date(Date.now() + 1000));
		await expect(files.get('bob', upload, 0)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		expect(await db.manager.existsBy(HeartlinkBlob, upload)).toBe(false);
		await expect(stat(join(storage, 'heartlink-files', blob.objectPath))).rejects.toMatchObject({ code: 'ENOENT' });
		expect(await db.manager.existsBy(HeartlinkCaseHold, { reportId: 'case', convId, convSeq: sent.convSeq!, active: true })).toBe(true);
		expect(await db.manager.existsBy(HeartlinkMessageTombstone, { messageId: sent.id })).toBe(true);
	});

	it('rejects stale metadata signatures and atomically covers an owner kick with the next epoch', async () => {
		const { roomId, convId } = await createRoom();
		const { next } = await joinRoom(roomId, bob);
		const sealed = await hl.seal(hl.randomBytes(32), origin, [roomId, 2], new Uint8Array([3]));
		const fields = [roomId, 2, 2, hl.hashStructure(sealed)];
		const update = { roomId, metadataRecord: sign(owner, 'room-meta', fields), metadataCiphertext: pack(sealed) };
		await expect(rooms.update('owner', { ...update, metadataRecord: sign(bob, 'room-meta', fields) })).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		expect(await rooms.update('owner', update)).toMatchObject({ metaRev: 2, metadataCiphertext: pack(sealed) });
		await expect(rooms.update('owner', update)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		const opId = ids.gen();
		const record = sign(owner, 'room-kick', [roomId, 'bob', next.head, 2, opId]);
		const after = await epoch(roomId, owner, 'rekey', [unpack(record)], { owner: 1 }, 3);
		const remove = { roomId, userId: 'bob', opId, record, epochCommit: { ...after.input, expectedAccessRev: after.input.expectedAccessRev + 1 } };
		await expect(rooms.remove('owner', { ...remove, epochCommit: after.input }, true)).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		expect(await db.manager.existsBy(MiChatRoomMembership, { roomId, userId: 'bob' })).toBe(true);
		await rooms.remove('owner', remove, true);
		expect((await dm.epochs('owner', convId, 1, 100)).pendingRekey).toBe(false);
		await db.manager.update(MiChatRoom, roomId, { isArchived: true });
		await expect(message(roomId, after, owner)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
	});

	it.each([true, false])('immediately removes access, freezes writes, allows remaining members to rekey (kick=%s)', async kick => {
		const { roomId, convId } = await createRoom();
		const { next } = await joinRoom(roomId, bob);
		const actor = kick ? owner : bob;
		const opId = ids.gen();
		const record = sign(actor, kick ? 'room-kick' : 'room-leave', [roomId, 'bob', next.head, 2, opId]);
		await rooms.remove(actor.userId, { roomId, userId: 'bob', record, opId }, kick);
		await expect(message(roomId, next, owner)).rejects.toMatchObject({ code: 'REKEY_REQUIRED' });
		await expect(dm.envelopes('bob', convId, 1, 100)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		const after = await epoch(roomId, owner, 'rekey', [unpack(record)], { owner: 1 }, 3);
		await expect(rooms.rekey('bob', roomId, after.input)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await rooms.rekey('owner', roomId, after.input);
		expect((await message(roomId, after, owner)).epoch).toBe(3);
		const endId = ids.gen();
		await rooms.terminate('owner', { roomId, authority: 'owner', expectedRev: 3, expectedParent: hl.toBase64Url(after.head), opId: endId,
			record: sign(owner, 'room-end', [roomId, after.id, after.head, 3, endId, 'owner', 'owner']) });
		await expect(message(roomId, after, owner)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await expect(rooms.invite('owner', { roomId, userId: 'bob', record })).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		expect((await dm.sync('bob', undefined, undefined, 100)).items.filter(i => i.convId === convId)).toEqual([]);
	});
});
