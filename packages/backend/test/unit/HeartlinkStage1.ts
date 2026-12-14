/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { enrollHeartlink, heartlinkRegistration, signedDmRequest } from '../heartlink-fixtures.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { verifySth, authenticateTicket, ThresholdVaultClient } from '@trekker-camp/heartlink-vault';
import { DataSource } from 'typeorm';
import * as hl from '@trekker-camp/heartlink-crypto';
import { loadConfig } from '@/config.js';
import { entities } from '@/postgres.js';
import { MiUser, MiChatMessage, HeartlinkIdentity, HeartlinkDevice, HeartlinkVaultBlob, HeartlinkKtLog, HeartlinkDeliveryOutbox, HeartlinkMessageTombstone, HeartlinkConversation, HeartlinkCaseHold, HeartlinkAbuseCase } from '@/models/_.js';
import { HeartlinkVaultService } from '@/core/heartlink/HeartlinkVaultService.js';
import { registerHeartlinkVaultProxy } from '@/server/heartlink-vault-proxy.js';
import { HeartlinkKeyService } from '@/core/heartlink/HeartlinkKeyService.js';
import { HeartlinkRetentionService } from '@/core/heartlink/HeartlinkRetentionService.js';
import { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { pack, unpack, zeroHash } from '@/core/heartlink/protocol.js';
import { createPushPayload } from '@/core/PushNotificationService.js';
import Create from '@/server/api/endpoints/chat/messages/create-to-user.js';
import CreateToRoom from '@/server/api/endpoints/chat/messages/create-to-room.js';
import Unreact from '@/server/api/endpoints/chat/messages/unreact.js';
import React from '@/server/api/endpoints/chat/messages/react.js';
import Delete from '@/server/api/endpoints/chat/messages/delete.js';
import Show from '@/server/api/endpoints/chat/messages/show.js';
import type { ChatService } from '@/core/ChatService.js';
import type { ChatEntityService } from '@/core/entities/ChatEntityService.js';
import type { RoleService } from '@/core/RoleService.js';
import type { MiLocalUser } from '@/models/User.js';
import type { UserAuthService } from '@/core/UserAuthService.js';
import type { IdService } from '@/core/IdService.js';
import type { GlobalEventService } from '@/core/GlobalEventService.js';

const config = loadConfig();
const schema = 'heartlink_unit_' + randomUUID().replaceAll('-', '');
const options = { type: 'postgres' as const, host: config.db.host, port: config.db.port,
	username: config.db.user, password: config.db.pass, database: config.db.db };
const admin = new DataSource(options);
const db = new DataSource({ ...options, entities, schema, synchronize: true });
const native = { id: 'alice' } as MiLocalUser;
const origin = 'https://heartlink.example';
const keys = new HeartlinkKeyService({ ...config, url: origin });
const events = { publishMainStream: vi.fn() } as unknown as GlobalEventService;
const chat = { checkDmPermission: vi.fn(), checkChatAvailability: vi.fn(), publishDm: vi.fn() } as unknown as ChatService;
const ids = { gen: () => randomUUID().replaceAll('-', '') } as IdService;
const dm = new HeartlinkDmService(db, keys, ids, chat, events, new HeartlinkRetentionService(db, chat));
const directory = new HeartlinkIdentityService(db, keys, events, {} as UserAuthService);
const id = hl.computeDmConvId(origin, 'alice', 'bob');
const convId = hl.toBase64Url(id);
const ek = hl.randomBytes(32);

const enroll = (userId: string) => enrollHeartlink(directory, origin, userId);

describe('Heartlink Stage 1', () => {
	beforeAll(async () => {
		await admin.initialize();
		await admin.query(`CREATE SCHEMA "${schema}"`);
		await db.initialize();
		for (const userId of ['alice', 'bob', 'vaultuser']) await db.manager.insert(MiUser, { id: userId, username: userId, usernameLower: userId });
	});

	afterAll(async () => {
		if (db.isInitialized) await db.destroy();
		if (admin.isInitialized) {
			await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
			await admin.destroy();
		}
	});

	it('commits the directory and both initial backups atomically and replays the same signed writes', async () => {
		const userId = 'newvault';
		await db.manager.insert(MiUser, { id: userId, username: userId, usernameLower: userId });
		const { request, mutation, deviceId, dk } = await heartlinkRegistration(origin, userId);
		const providerId = 'fixture';
		const profileId = 'v1';
		const commitments = hl.splitOprfSecret().shares.map(share => share.commitment);
		const root = pack(await hl.seal(hl.randomBytes(32), origin, ['root', userId, 1], hl.randomBytes(64)));
		const wrapped = await hl.seal(hl.randomBytes(32), origin, ['pin-slot', userId, 'slot', 1, providerId], hl.randomBytes(32));
		const slotBody = [userId, 'slot', 1, providerId, profileId, commitments, wrapped];
		const binding = [userId, randomUUID(), 0, 1, hl.hashStructure(slotBody), hl.hashStructure(unpack(root)), hl.hashStructure(commitments)];
		const slot = pack([binding, 'slot', commitments, wrapped]);
		const sign = (kind: string, blob: string) => pack(hl.hybridSign(origin, 'vault-blob', [userId, kind, '1', hl.toBase64Url(zeroHash),
			providerId, 1, deviceId, blob, (kind === 'root' ? 'root-' : 'slot-') + request.opId], dk.secretKey));
		const nodeKeys = Array.from({ length: 3 }, () => hl.generateHybridSignKeyPair().publicKey);
		const envelopes = nodeKeys.map(() => [hl.randomBytes(16), hl.randomBytes(32), [0, wrapped]]);
		const vault = new HeartlinkVaultService(db, keys, events);
		for (const node of ['VPS', 'CF', 'VERCEL']) vi.stubEnv('HEARTLINK_VAULT_' + node + '_URL', 'https://vault.example');
		try {
			const register = (slotSig: string) => vault.initialRegistration(userId, request.opId, mutation.deviceCert, pack([
				providerId, profileId, deviceId, root, sign('root', root), slot, slotSig, nodeKeys, envelopes,
			]));
			const invalid = register(sign('pin-slot', root));
			await expect(directory.change(userId, request, mutation, invalid.save)).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
			for (const entity of [HeartlinkIdentity, HeartlinkDevice, HeartlinkVaultBlob, HeartlinkKtLog]) {
				expect(await db.manager.countBy(entity, { userId })).toBe(0);
			}
			const valid = register(sign('pin-slot', slot));
			const first = await directory.change(userId, request, mutation, valid.save);
			expect(await directory.change(userId, request, mutation, valid.save)).toEqual(first);
			expect(await db.manager.countBy(HeartlinkVaultBlob, { userId })).toBe(3);
			expect(await db.manager.countBy(HeartlinkKtLog, { userId })).toBe(1);
			let head = (await vault.get(userId, 'pin-slot', '1', 1)).headHash;
			const replacement = (rootHash: hl.Cbor, generation = 2) => {
				const hash = hl.hashStructure([userId, 'next', generation, providerId, profileId, commitments, wrapped]);
				const next = [userId, randomUUID(), generation - 1, generation, hash, rootHash, hl.hashStructure(commitments)];
				const blob = pack([next, 'next', commitments, wrapped]);
				const opId = randomUUID();
				const signature = pack(hl.hybridSign(origin, 'vault-blob', [userId, 'pin-slot', '1', head, providerId, 2, deviceId, blob, opId], dk.secretKey));
				return { kind: 'pin-slot', objectId: '1', expectedHead: head, deviceId, providerId, keyGen: 2, blob, signature, opId,
					pinRelay: pack([profileId, nodeKeys, envelopes]) };
			};
			const relay = vi.spyOn(ThresholdVaultClient.prototype, 'relayRegistration');
			try {
				const update = replacement(binding[5]);
				await expect(vault.put(userId, { ...update, pinRelay: pack([profileId, nodeKeys, []]) })).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
				await expect(vault.put(userId, replacement(hl.randomBytes(48)))).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
				await expect(vault.put(userId, replacement(binding[5], 3))).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
				expect(relay).not.toHaveBeenCalled();
				expect(await db.manager.countBy(HeartlinkVaultBlob, { userId, kind: 'pin-slot' })).toBe(1);
				relay.mockRejectedValueOnce(new Error('Node unavailable')).mockResolvedValueOnce([[], [], []]);
				await expect(vault.put(userId, update)).rejects.toMatchObject({ code: 'PIN_UNAVAILABLE' });
				const stored = await vault.get(userId, 'pin-slot', '1', 2);
				expect(stored).not.toHaveProperty('pinRelay');
				expect(stored).not.toHaveProperty('pinReceipts');
				expect(await vault.put(userId, update)).toMatchObject({ headHash: stored.headHash, pinReceipts: pack([[], [], []]) });
				head = stored.headHash;
			} finally {
				relay.mockRestore();
			}
			for (let i = 3; i <= 10; i++) {
				const opId = randomUUID();
				const signature = pack(hl.hybridSign(origin, 'vault-blob',
					[userId, 'pin-slot', '1', head, providerId, i, deviceId, slot, opId], dk.secretKey));
				const row = await vault.put(userId, { kind: 'pin-slot', objectId: '1', expectedHead: head, deviceId, providerId, keyGen: i, blob: slot, signature, opId });
				head = row.headHash;
			}
			expect(await vault.get(userId, 'pin-slot', '1', 1, true)).toMatchObject({
				revision: 1, more: true, updates: Array.from({ length: 7 }, (_, index) => ({ revision: index + 2 })),
			});
			expect(await vault.get(userId, 'pin-slot', '1', 9, true)).toMatchObject({ revision: 9, more: false, updates: [{ revision: 10, headHash: head }] });
			expect(await vault.get(userId, 'pin-slot', '1', 1)).not.toHaveProperty('updates');
			await expect(vault.get(userId, 'pin-slot', '1', 11, true)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('rejects unsigned plaintext DM and v1 room writes while allowing server-managed v0 rooms and owner deletes', async () => {
		const message = { id: 'v0', fromUserId: native.id, encryptionVersion: 0, text: 'legacy', toRoomId: null };
		const roomMessage = { id: 'room-v0', fromUserId: native.id, encryptionVersion: 0, text: 'hello', toRoomId: 'plainroom', reactions: [] };
		const legacyChat = {
			checkChatAvailability: vi.fn(),
			findMessageById: async (id: string) => id === 'room-v0' ? roomMessage : message,
			findMyMessageById: async () => message,
			findRoomById: async (id: string) => id === 'oldroom'
				? { id, protocolVersion: 1 }
				: { id, protocolVersion: 0, terminatedAt: null, isArchived: false },
			createMessageToRoom: vi.fn(async () => roomMessage),
			reactToRoomMessage: vi.fn(async () => {}),
			unreactToRoomMessage: vi.fn(async () => {}),
			deleteMessage: vi.fn(),
		} as unknown as ChatService;
		const driveRepo = { findOneBy: vi.fn() } as never;
		const entity = { packMessageDetailed: async () => message, packMessageLiteForRoom: async () => roomMessage } as unknown as ChatEntityService;
		await expect(new Create(dm, entity).exec({ toUserId: 'bob', text: 'hello' }, native, null)).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await expect(new Create(dm, entity).exec({ toUserId: 'bob', encryptionVersion: 1, fileId: 'file' }, native, null)).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await expect(new CreateToRoom(dm, entity, legacyChat, driveRepo).exec({ toRoomId: 'oldroom', text: 'hello' }, native, null)).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		expect(await new CreateToRoom(dm, entity, legacyChat, driveRepo).exec({ toRoomId: 'plainroom', text: 'hello' }, native, null)).toBe(roomMessage);
		await expect(new Unreact(dm, legacyChat).exec({ messageId: 'v0', reaction: 'x' }, native, null)).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await expect(new React(dm, legacyChat).exec({ messageId: 'v0', reaction: 'x' }, native, null)).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await new React(dm, legacyChat).exec({ messageId: 'room-v0', reaction: '👍' }, native, null);
		await new Unreact(dm, legacyChat).exec({ messageId: 'room-v0', reaction: '👍' }, native, null);
		expect(legacyChat.reactToRoomMessage).toHaveBeenCalledWith(native, roomMessage, '👍');
		expect(legacyChat.unreactToRoomMessage).toHaveBeenCalledWith(native, roomMessage, '👍');
		expect(await new Show(legacyChat, {} as RoleService, entity).exec({ messageId: 'v0' }, native, null)).toBe(message);
		await new Delete(legacyChat, dm).exec({ messageId: 'v0' }, native, null);
		expect(legacyChat.deleteMessage).toHaveBeenCalledWith(message);
	});

	it('atomically accepts offline genesis, detects stale heads and replaces the original slot on deletion', async () => {
		const bob = await enroll('bob');
		const request = signedDmRequest(origin, bob, 'alice', 'First contact 📨');
		await expect(dm.sendRequest('alice', { ...request, toUserId: 'bob' })).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await expect(dm.sendRequest('bob', { ...request, text: 'changed' })).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await expect(dm.sendRequest('bob', signedDmRequest(origin, bob, 'alice', ' ', 'unknown'))).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		await expect(dm.sendRequest('bob', signedDmRequest(origin, bob, 'alice', ' '))).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
		vi.mocked(chat.publishDm).mockRejectedValueOnce(new Error('temporary notification outage'));
		const initial = await dm.sendRequest('bob', request);
		expect(await db.manager.existsBy(HeartlinkDeliveryOutbox, { messageId: initial.id })).toBe(true);
		const [duplicate] = await Promise.all([dm.sendRequest('bob', request), dm.sendRequest('bob', request)]);
		expect(await db.manager.existsBy(HeartlinkDeliveryOutbox, { messageId: initial.id })).toBe(false);
		expect(chat.publishDm).toHaveBeenCalledTimes(2);
		const lookup = new Show({ ...chat, findMessageById: async () => initial } as unknown as ChatService, { isModerator: async () => true } as unknown as RoleService, {} as ChatEntityService);
		await expect(lookup.exec({ messageId: initial.id }, { id: 'vaultuser' } as MiLocalUser, null)).rejects.toMatchObject({ code: 'NO_SUCH_MESSAGE' });
		expect(initial.id).toBe(duplicate.id);
		expect(initial).toMatchObject({ encryptionVersion: 0, kind: 'request', fromUserId: 'bob', toUserId: 'alice' });
		expect(initial.text).toMatch(/^hl-srv-v1:/);
		expect(initial.text).not.toContain(request.text);
		expect(await dm.plainHistory('alice', 'bob', undefined, 100)).toEqual([{ id: initial.id, text: request.text }]);
		expect(await dm.plainHistory('vaultuser', undefined, undefined, 100)).toEqual([]);
		expect(await dm.status('bob', 'alice')).toEqual({ mode: 'request' });
		expect(await dm.status('alice', 'bob')).toEqual({ mode: 'reply' });
		await expect(dm.sendRequest('bob', signedDmRequest(origin, bob, 'alice', 'changed', undefined, request.clientMsgId))).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		const alice = await enroll('alice');
		const users = [bob, alice];
		expect(await dm.status('bob', 'alice')).toEqual({ mode: 'request' });
		await expect(dm.sendRequest('alice', signedDmRequest(origin, alice, 'bob'))).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await dm.sendRequest('bob', signedDmRequest(origin, bob, 'alice', 'Still waiting'));
		expect(await db.manager.existsBy(HeartlinkConversation, { convId })).toBe(false);
		const dir = users.map(u => [u.userId, 1] as const);
		const roster = hl.computeRosterHash(origin, users.map(u => [u.userId, 1, 'dm', 1]));
		const accounts = users.map(u => [u.userId, 1, 1, hl.sha384(u.inbox.publicKey), 1, hl.T(origin, 'device', [[u.deviceId, hl.hashStructure(u.cert), 'active']])]);
		const access = hl.computeAccessHash(origin, roster, dir, accounts, [], false, 1);
		const header: hl.EpochHeader = [id, 1, zeroHash, 1, 'genesis', dir, roster, access, hl.computeEpochCommit(ek, origin, id, 1, zeroHash, roster, access), alice.deviceId, 1];
		const envelopes = await Promise.all(users.map(u => hl.wrapKey(origin, u.inbox.publicKey, ek, ['epoch-key', hl.hashStructure(header), 'account', u.userId, 1])));
		const rows = users.map((u, index) => ['account', u.userId, 1, hl.hashStructure(envelopes[index])]);
		const commit = hl.buildEpochCommit(origin, header, zeroHash, rows, alice.dk.secretKey);
		const head = hl.hashStructure(commit);
		const expectedEpochHash = hl.toBase64Url(head);
		const initialCommit = { expectedParent: hl.toBase64Url(zeroHash), expectedAccessRev: 0, opId: randomUUID(), commit: pack(commit),
			envelopes: users.map((u, index) => ({ recipientId: u.userId, envelope: pack(envelopes[index]) })) };
		await expect(dm.commit('bob', 'alice', initialCommit)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
		const wire = await hl.encryptMessageWire(origin, ek, [1, 1, id, 1, head, 'message', null, 'alice', alice.deviceId, null, hl.randomBytes(16), 0, null, null],
			[['offline message', null], [], null], [], alice.dk.secretKey);
		const input = { wire: pack(wire), expectedEpochHash, initialCommit };
		await expect(dm.send('alice', 'bob', { ...input, expectedEpochHash: hl.toBase64Url(zeroHash) }, 'message', null)).rejects.toMatchObject({ code: 'STALE_EPOCH' });
		expect(await db.manager.existsBy(HeartlinkConversation, { convId })).toBe(false);
		const [first, retry] = await Promise.all([dm.send('alice', 'bob', input, 'message', null), dm.send('alice', 'bob', input, 'message', null)]);
		expect(first.id).toBe(retry.id);
		expect(await dm.status('alice', 'bob')).toEqual({ mode: 'encrypted' });
		expect(await dm.status('bob', 'alice')).toEqual({ mode: 'encrypted' });
		expect((await dm.sendRequest('bob', request)).id).toBe(initial.id);
		await expect(dm.sendRequest('bob', signedDmRequest(origin, bob, 'alice'))).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		await expect(dm.sendRequest('alice', signedDmRequest(origin, alice, 'bob'))).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		expect(first.convSeq).toBe('2');
		const page = await dm.sync('bob', convId, undefined, 1);
		expect(page.hasMore).toBe(true);
		expect((await dm.sync('bob', convId, page.cursor, 1)).items[0].convSeq).toBe('2');
		await expect(dm.sync('alice', convId, page.cursor, 1)).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
		const headView = await directory.directory('alice');
		expect(verifySth({ origin, logId: 'heartlink-directory-v1', keyId: keys.directoryKeyId,
			directoryKey: unpack(keys.publicKeys().directory) as hl.HybridPair }, unpack(headView.signedHead))[0][1]).toBeGreaterThan(0);
		const stamp: hl.DeliveryStamp = [unpack(first.stampBody!) as hl.StampBody, unpack(first.serverStamp!) as hl.HybridPair];
		expect(keys.verify(stamp, wire)).toBe(true);
		const { items: [envelope] } = await dm.envelopes('bob', convId, 1, 100);
		const recovered = await hl.unwrapKey(origin, bob.inbox.secretKey, bob.inbox.publicKey,
			[hl.fromBase64Url(envelope.kemCt), unpack(envelope.sealedKey) as hl.Sealed], ['epoch-key', hl.hashStructure(header), 'account', 'bob', 1]);
		expect((await hl.decryptAndVerifyMessageWire(origin, recovered, wire, alice.dk.publicKey)).body[0][0]).toBe('offline message');
		const reaction = await hl.encryptMessageWire(origin, ek, [1, 1, id, 1, head, 'react', first.id, 'bob', bob.deviceId, null,
			hl.randomBytes(16), 0, null, null], [[null, null], [], '⭐'], [], bob.dk.secretKey);
		const react = await dm.control('bob', first.id, { wire: pack(reaction), expectedEpochHash }, 'react');
		expect(react.convSeq).toBe('3');
		const unreact = await hl.encryptMessageWire(origin, ek, [1, 1, id, 1, head, 'unreact', first.id, 'bob', bob.deviceId, null,
			hl.randomBytes(16), 1, hl.computeWireHash(reaction), react.id], [[null, null], [], null], [], bob.dk.secretKey);
		expect((await dm.control('bob', first.id, { wire: pack(unreact), expectedEpochHash }, 'unreact')).convSeq).toBe('4');
		const deletion = await hl.encryptMessageWire(origin, ek, [1, 1, id, 1, head, 'delete', first.id, 'alice', alice.deviceId, null,
			hl.randomBytes(16), 9007199254740993n, hl.computeWireHash(wire), null], [[null, null], [], null], [], alice.dk.secretKey);
		await expect(dm.control('alice', first.id, { wire: pack(deletion), expectedEpochHash: hl.toBase64Url(zeroHash) }, 'delete')).rejects.toMatchObject({
			code: 'STALE_EPOCH', info: { commit: pack(commit) },
		});
		const removed = await dm.control('alice', first.id, { wire: pack(deletion), expectedEpochHash }, 'delete');
		expect(removed.convSeq).toBe('5');
		expect((await db.manager.findOneByOrFail(MiChatMessage, { id: removed.id })).senderCounter).toBe('9007199254740993');
		const globalPage = await dm.sync('bob', undefined, undefined, 100);
		expect(globalPage.items.map(slot => slot.convSeq)).toEqual(['1', '2', '3', '4', '5']);
		const { deleteEventId, ...anchor } = await db.manager.findOneByOrFail(HeartlinkMessageTombstone, { messageId: first.id });
		expect(deleteEventId).toBe(removed.id);
		expect(anchor).toEqual({ messageId: first.id, convId, convSeq: first.convSeq, fromUserId: 'alice', serverCreatedAt: first.serverCreatedAt,
			deletedAt: removed.serverCreatedAt, wireHash: first.wireHash, frankingTag: first.frankingTag, stampBody: first.stampBody, serverStamp: first.serverStamp });
		expect((await db.manager.findOneByOrFail(MiChatMessage, { id: first.id })).wire).toBeNull();
		expect((await dm.sync('bob', convId, undefined, 100)).items.map(item => item.type)).toEqual(['control', 'tombstone', 'control', 'control', 'control']);
		const retention = new HeartlinkRetentionService(db, chat);
		const later = Date.now() + 61 * 86400000;
		await db.manager.insert(HeartlinkAbuseCase, { reportId: 'case', convId, reporterSubject: 'r', respondentSubject: 's', accessSnapshot: {}, caseKeyId: 'key', createdAt: new Date() });
		await db.manager.insert(HeartlinkCaseHold, { reportId: 'case', convId, convSeq: first.convSeq!, historicalAuth: first.stampBody!, active: true });
		await retention.purge(later);
		expect(await db.manager.existsBy(HeartlinkMessageTombstone, { messageId: first.id })).toBe(true);
		await db.manager.update(HeartlinkCaseHold, { reportId: 'case' }, { active: false });
		await retention.purge(later);
		expect(await db.manager.existsBy(MiChatMessage, { id: removed.id })).toBe(false);
		expect(await db.manager.existsBy(HeartlinkMessageTombstone, { messageId: first.id })).toBe(false);
		await expect(dm.send('alice', 'bob', input, 'message', null)).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
	});

	it('keeps full-device additions in the same epoch and freezes the conversation on revocation', async () => {
		const identity = await enroll('vaultuser');
		const { ik, userId, opaque, signedBundle, deviceId, cert } = identity;
		const device = hl.generateHybridSignKeyPair();
		const opId = randomUUID();
		const otherId = 'new-device';
		const fields = [userId, 1, otherId, 'full', device.publicKey, hl.xwingKeyGen().publicKey, Date.now() - 1000, Date.now() + 60000, 1];
		const certificate = [fields, hl.hybridSign(origin, 'device', fields, ik.secretKey)];
		const conv = await db.manager.save(db.manager.create(HeartlinkConversation, { convId: 'fixture', userA: userId, userB: 'bob',
			headHash: convId, currentEpoch: 1, accessRev: 1, lastReceiptHash: convId }));
		const signChange = async (kind: string, revision: number, security: number, revoked: boolean) => {
			const view = await directory.directory(userId);
			const event = unpack(view.history.at(-1)!.event) as readonly hl.Cbor[];
			const deviceRoot = hl.T(origin, 'device', [[deviceId, hl.hashStructure(cert), 'active'], [otherId, hl.hashStructure(certificate), revoked ? 'revoked' : 'active']]);
			const value = [revision, 1, hl.hashStructure(ik.publicKey), 1, hl.hashStructure(signedBundle), security, deviceRoot,
				hl.T(origin, 'grant-access', []), new hl.SparseMerkleTree(origin, 'kt-conv').root];
			return pack(hl.hybridSign(origin, 'kt-event', ['heartlink-directory-v1', kind, opaque, 1, revision, hl.hashStructure(event[0]),
				hl.sha384(hl.domainEncode(origin, 'directory-value', [value]))], ik.secretKey));
		};
		const addition = await directory.change(userId, { opId, expectedDirectoryRev: 1, expectedSecurityRev: 1, directorySignature: await signChange('add-full-device', 2, 1, false) },
			{ kind: 'register-device', deviceCert: pack(certificate), proofOfPossession: pack(hl.hybridSign(origin, 'device-possession',
				[userId, 1, otherId, opId, hl.hashStructure(certificate)], device.secretKey)) });
		expect(addition.securityRev).toBe(1);
		expect((await db.manager.findOneByOrFail(HeartlinkConversation, { convId: conv.convId })).pendingRekey).toBe(false);
		const vault = new HeartlinkVaultService(db, keys, events);
		expect((await vault.get(userId, 'inbox-archive', '1-1', 1)).keyGen).toBe(1);
		const ticket = keys.signVaultTicket(userId, 'eval', 'cf');
		expect(authenticateTicket(unpack(ticket), { origin, userId, op: 'eval', nodeId: 'cf' },
			unpack(keys.publicKeys().vault) as hl.HybridPair, Date.now()).jti).toBeTruthy();
		const blob = { kind: 'manifest-page', objectId: 'page1', expectedHead: hl.toBase64Url(zeroHash), deviceId: otherId,
			providerId: 'account', keyGen: 1, blob: pack(hl.randomBytes(128)), opId: randomUUID(), signature: '' };
		const signBlob = () => pack(hl.hybridSign(origin, 'vault-blob',
			[userId, blob.kind, blob.objectId, blob.expectedHead, blob.providerId, blob.keyGen, otherId, blob.blob, blob.opId], device.secretKey));
		blob.signature = signBlob();
		const stored = await vault.put(userId, blob);
		expect((await vault.put(userId, blob)).headHash).toBe(stored.headHash);
		blob.opId = randomUUID();
		blob.signature = signBlob();
		await expect(vault.put(userId, blob)).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		const revokeId = randomUUID();
		await directory.change(userId, { opId: revokeId, expectedDirectoryRev: 2, expectedSecurityRev: 1,
			directorySignature: await signChange('revoke-device', 3, 2, true) }, { kind: 'revoke-device', deviceId: otherId,
			signedRevocation: pack(hl.hybridSign(origin, 'device-revoke', [userId, 1, otherId, 1, revokeId], ik.secretKey)) });
		expect((await db.manager.findOneByOrFail(HeartlinkConversation, { convId: conv.convId })).pendingRekey).toBe(true);
		await expect(vault.put(userId, blob)).rejects.toMatchObject({ code: 'HEARTLINK_ACCESS_DENIED' });
	});

	it('binds a relayed public handshake to the account and selected node and keeps legacy tickets usable', async () => {
		const vault = new HeartlinkVaultService(db, keys, events);
		const client = hl.createVaultClientHello('alice', 'cf', 'test', 'v1');
		const node = hl.generateHybridSignKeyPair();
		for (const name of ['VPS', 'CF', 'VERCEL']) vi.stubEnv('HEARTLINK_VAULT_' + name + '_URL', 'https://vault.example');
		const fetcher = vi.fn(async (request: Request) => {
			expect(request.headers.get('x-heartlink-user')).toBe('alice');
			expect(request.url).toBe('https://vault.example/heartlink-vault/v1/nodes/cf/hello');
			const [op, proof, hello] = hl.decodeCbor(new Uint8Array(await request.arrayBuffer())) as hl.Cbor[];
			expect(op).toBe('eval');
			expect(hello).toEqual(client);
			const claims = authenticateTicket(proof, { origin, userId: 'alice', op: 'eval', nodeId: 'cf' },
				unpack(keys.publicKeys().vault) as hl.HybridPair, Date.now());
			expect(claims.jti).toBeTruthy();
			const response = hl.respondVaultServerHello(origin, client, 'cf', node.secretKey, Date.now() + 60000);
			return new Response(hl.encodeCbor(response.hello));
		});
		vi.stubGlobal('fetch', fetcher);
		try {
			expect((await vault.ticket('alice', 'eval', 'cf')).ticket).toBeTruthy();
			await expect(vault.ticket('bob', 'eval', 'cf', pack(client))).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
			await expect(vault.ticket('alice', 'eval', 'vps', pack(client))).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
			expect(fetcher).not.toHaveBeenCalled();
			const result = await vault.ticket('alice', 'eval', 'cf', pack(client));
			if (!('hello' in result) || !result.hello) throw new Error('Missing signed hello');
			hl.establishVaultClientSession(origin, client, unpack(result.hello) as hl.ServerHello, node.publicKey).session.close();
			expect(fetcher).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		}
	});

	it('forwards only the selected vault node and caps request and response bodies', async () => {
		const app = Fastify();
		for (const node of ['VPS', 'CF', 'VERCEL']) vi.stubEnv('HEARTLINK_VAULT_' + node + '_URL', 'https://vault.example');
		const fetcher = vi.fn(async (request: Request) => {
			expect(request.headers.has('authorization')).toBe(false);
			expect(request.headers.has('cookie')).toBe(false);
			expect(request.url).toBe('https://vault.example/heartlink-vault/v1/nodes/cf/hello');
			return new Response(await request.arrayBuffer(), { headers: { 'content-type': 'application/cbor', 'set-cookie': 'leak' } });
		});
		vi.stubGlobal('fetch', fetcher);
		try {
			await app.register(registerHeartlinkVaultProxy);
			const headers = { 'content-type': 'application/cbor', authorization: 'canary', cookie: 'canary' };
			const request = { method: 'POST' as const, url: '/heartlink-vault/v1/nodes/cf/hello', headers };
			const response = await app.inject({ ...request, payload: Buffer.from([0, 1, 2]) });
			expect(response.statusCode).toBe(200);
			expect(response.rawPayload).toEqual(Buffer.from([0, 1, 2]));
			expect(response.headers['set-cookie']).toBeUndefined();
			expect((await app.inject({ ...request, payload: Buffer.alloc(1048577) })).statusCode).toBe(413);
			fetcher.mockResolvedValueOnce(new Response(new Uint8Array(1048577)));
			expect((await app.inject({ ...request, payload: Buffer.from([1]) })).statusCode).toBe(413);
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			await app.close();
		}
	});

	it('constructs a fresh allowlisted wake even when a chat caller supplies sensitive fields', () => {
		const message = { encryptionVersion: 1, text: 'canary', fromUser: { username: 'canary' }, roomName: 'canary', wire: 'canary' };
		const result = createPushPayload('canary', 'newChatMessage', message as never);
		expect(result).toEqual({ type: 'heartlinkWake', body: { v: 1, wakeId: expect.any(String), route: '/chat' } });
		expect(JSON.stringify(result)).not.toContain('canary');
		expect(createPushPayload('canary', 'heartlinkWake', undefined)).not.toEqual(result);
	});
});
