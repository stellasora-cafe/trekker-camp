/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { permissions } from 'misskey-js';
import { ApiCallService, resolveApiEndpoint } from '@/server/api/ApiCallService.js';
import { MainChannel } from '@/server/api/stream/channels/main.js';
import { relayCaseRequest } from '@/core/heartlink/moderation-transport.js';
import { listenAgent } from '@/server/api/stream/heartlink-agent.js';
import * as appealList from '@/server/api/endpoints/heartlink/abuse-appeals/list.js';
import ReportEndpoint from '@/server/api/endpoints/users/report-abuse.js';
import * as readAll from '@/server/api/endpoints/chat/read-all.js';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource } from 'typeorm';
import * as hl from '@trekker-camp/heartlink-crypto';
import { KtWitnessEngine, StagedTransaction } from '@trekker-camp/heartlink-vault';
import type { Transaction, VaultNodeStore } from '@trekker-camp/heartlink-vault';
import { enrollHeartlink, signedDmRequest } from '../heartlink-fixtures.js';
import { loadConfig } from '@/config.js';
import { entities } from '@/postgres.js';
import { HeartlinkAbuseAppeal, HeartlinkAbuseCase, HeartlinkAbuseEvidence, HeartlinkAbuseSubmission, HeartlinkAgentDelegation, HeartlinkBlob, HeartlinkCaseHold, HeartlinkConversation, HeartlinkConversationEpoch,
	HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkKtLog, MiAbuseUserReport, MiAccessToken, MiChatMessage, MiUser } from '@/models/_.js';
import { HeartlinkAbuseService, detachCaseActor } from '@/core/heartlink/HeartlinkAbuseService.js';
import { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';
import { HeartlinkCaseKeyService } from '@/core/heartlink/HeartlinkCaseKeyService.js';
import { HeartlinkDmService } from '@/core/heartlink/HeartlinkDmService.js';
import { HeartlinkIdentityService } from '@/core/heartlink/HeartlinkIdentityService.js';
import { HeartlinkKeyService } from '@/core/heartlink/HeartlinkKeyService.js';
import { HeartlinkKtService } from '@/core/heartlink/HeartlinkKtService.js';
import { HeartlinkRetentionService } from '@/core/heartlink/HeartlinkRetentionService.js';
import { AbuseReportNotificationService } from '@/core/AbuseReportNotificationService.js';
import { AbuseReportService } from '@/core/AbuseReportService.js';
import { caseWindow } from '@/core/heartlink/case-window.js';
import { encodeRequest } from '@/core/heartlink/case-evidence.js';
import { agentRead, agentWrite, lease, requestDigest } from '@/core/heartlink/agent-access.js';
import { pack, unpack, zeroHash } from '@/core/heartlink/protocol.js';
import { HeartlinkFileService } from '@/core/heartlink/HeartlinkFileService.js';
import type { ChatService } from '@/core/ChatService.js';
import type { GlobalEventService, MainEventTypes } from '@/core/GlobalEventService.js';
import type { IdService } from '@/core/IdService.js';
import type { RoleService } from '@/core/RoleService.js';
import type { UserAuthService } from '@/core/UserAuthService.js';

const config = loadConfig();
const schema = 'heartlink_s34_' + randomUUID().replaceAll('-', '');
const options = { type: 'postgres' as const, host: config.db.host, port: config.db.port, database: config.db.db, username: config.db.user, password: config.db.pass };
const pg = new DataSource(options);
const db = new DataSource({ ...options, schema, entities, synchronize: true });
const origin = 'https://heartlink.example';
const keys = new HeartlinkKeyService({ ...config, url: origin });
const ids = { gen: () => randomUUID().replaceAll('-', '') } as IdService;
const sent = vi.fn();
const events = { publishMainStream: sent, publishAdminStream: sent } as unknown as GlobalEventService;
const chat = { checkChatAvailability: vi.fn(), checkDmPermission: vi.fn(), publishDm: vi.fn() } as unknown as ChatService;
const kt = new HeartlinkKtService(db, keys);
const directory = new HeartlinkIdentityService(db, keys, events, {} as UserAuthService, kt);
const dm = new HeartlinkDmService(db, keys, ids, chat, events, new HeartlinkRetentionService(db, chat));
const agents = new HeartlinkAgentService(db, keys, events, chat);
const roles = { getModeratorIds: async () => ['mod'], isModerator: async ({ id }: { id: string }) => id === 'mod', getUserPolicies: async () => ({ maxFileSizeMb: 10, driveCapacityMb: 20 }) } as unknown as RoleService;
const notifier = new AbuseReportNotificationService({ email: 'mod@example.test' } as never, { manager: db.manager } as never,
	{ on: vi.fn() } as never, ids, roles, { enqueueSystemWebhook: sent } as never, { sendEmail: sent } as never,
	{} as never, events, { packMany: async () => [] } as never);
let files: HeartlinkFileService;
let cases: HeartlinkAbuseService;
const attachment = hl.generateFileCapability();
const undisclosedAttachment = hl.generateFileCapability();
let cachedFrame: Uint8Array;
const legacy = new AbuseReportService(db.getRepository(MiAbuseUserReport) as never, db.getRepository(MiUser) as never, ids, notifier, {} as never, {} as never, {} as never, {} as never);
const rawId = hl.computeDmConvId(origin, 'alice', 'bob');
const convId = hl.toBase64Url(rawId);
let keyDir: string;
type Actor = Awaited<ReturnType<typeof enrollHeartlink>>;
let alice: Actor, bob: Actor;
const ek = hl.randomBytes(32);
let epochHash: Uint8Array;
let liveEpoch = 1;
let currentKey = ek;
const counters = new Map<string, { n: number; wire: hl.MessageWire }>();
const messages: { message: MiChatMessage; wire: hl.MessageWire }[] = [];

async function uploadAttachment(capability: hl.FileCapability, text: string) {
	const frames: Uint8Array[] = [];
	const cleartext = new TextEncoder().encode(text);
	const { manifest, fileHash } = await hl.encryptAttachment(origin, capability, 'original', cleartext.length, [cleartext], frame => { frames.push(frame); });
	const upload = { convId, blobId: hl.toBase64Url(capability[0]) };
	await files.begin('bob', { ...upload, streamKind: 'original', expectedParts: 1, expectedBytes: frames[0].length });
	await files.putPart('bob', { ...upload, index: 0, ciphertext: hl.toBase64Url(frames[0]) });
	await files.finish('bob', { ...upload, manifest: pack(manifest) });
	const entry: hl.MessageBody[1][number] = [manifest, fileHash, null];
	return { capability, entry, frame: frames[0] };
}

async function send(actor: Actor, text: string | null, target: string | null = null, attached: Awaited<ReturnType<typeof uploadAttachment>>[] = []) {
	const last = counters.get(actor.userId);
	const kind = target ? 'delete' : 'message';
	const n = last ? last.n + 1 : 0;
	const wire = await hl.encryptMessageWire(origin, currentKey, [1, 1, rawId, liveEpoch, epochHash, kind, target, actor.userId, actor.deviceId, null,
		hl.randomBytes(16), n, last ? hl.computeWireHash(last.wire) : null, null], [[text, null], attached.map(file => file.entry), null], attached.map(file => file.capability), actor.dk.secretKey);
	const message = await dm.send(actor.userId, actor === alice ? 'bob' : 'alice', { wire: pack(wire), expectedEpochHash: hl.toBase64Url(epochHash) }, kind, target);
	counters.set(actor.userId, { n, wire });
	return { message, wire };
}

async function opening(index: number) {
	const { message, wire } = messages[index];
	const actor = message.fromUserId === 'alice' ? alice : bob;
	const epoch = await db.manager.findOneByOrFail(HeartlinkConversationEpoch, { convId, epoch: 1 });
	const snapshot = await db.manager.findOneByOrFail(HeartlinkKtLog, { userId: actor.userId, directoryRev: 1 });
	const stamp = [unpack(message.stampBody!) as hl.StampBody, unpack(message.serverStamp!) as hl.HybridPair] as const;
	const anchor = { dmUsers: ['alice', 'bob'] as const, siteKey: unpack(keys.publicKeys().delivery) as hl.HybridPair, deviceKey: actor.dk.publicKey,
		receiptHash: hl.computeReceiptHash(stamp), authStateHash: stamp[0][14], actorCertChain: [actor.ik.publicKey, actor.signedBundle, actor.cert],
		epochAuthProof: [unpack(epoch.manifest), unpack(epoch.membershipAuth), unpack(snapshot.event)] };
	const peer = actor === alice ? bob : alice;
	const peerDevice = { userId: peer.userId, deviceId: peer.deviceId, directoryRev: 1, publicKey: peer.dk.publicKey, active: true, full: true };
	const receipt = index === 1 ? await hl.signPeerVerifiedReceipt(origin, ek, wire, stamp, anchor, peerDevice, peer.dk.secretKey) : null;
	return hl.createSelectiveOpening(origin, ek, wire, stamp, anchor, index === 1 ? [attachment[0]] : [],
		receipt ? [peer.userId, peer.deviceId, 1, receipt] : null);
}

function store(): VaultNodeStore {
	const committed = new Map<string, hl.Cbor>();

	async function transaction<T>(fn: (tx: Transaction) => Promise<T>) {
		const tx = new StagedTransaction(async (bucket, key) => committed.get(bucket + '/' + key) ?? null);
		const result = await fn(tx);
		for (const [key, entry] of tx.writes) committed.set(key, entry.value);
		return result;
	}

	return { withWitnessTransaction: transaction, withUserTransaction: (_, fn) => transaction(fn) };
}

describe('Heartlink Stage 3 and 4 on PostgreSQL', () => {
	beforeAll(async () => {
		keyDir = await mkdtemp(join(tmpdir(), 'heartlink-case-keys-'));
		vi.stubEnv('HEARTLINK_CASE_KEYS_DIR', join(keyDir, 'keys'));
		vi.stubEnv('HEARTLINK_CASE_ERASURES_DIR', join(keyDir, 'erasures'));
		vi.stubEnv('HEARTLINK_FILES_DIR', join(keyDir, 'files'));
		files = new HeartlinkFileService(db, { ...config, url: origin }, chat, roles, { calcDriveUsageOf: async () => 0 } as never);
		cases = new HeartlinkAbuseService(db, keys, new HeartlinkCaseKeyService(keys), files, ids, roles, events, notifier);
		await pg.initialize(); await pg.query('CREATE SCHEMA "' + schema + '"'); await db.initialize();
		for (const userId of ['alice', 'bob', 'mod']) await db.manager.insert(MiUser, { id: userId, username: userId, usernameLower: userId });
		[bob, alice] = await Promise.all(['bob', 'alice'].map(id => enrollHeartlink(directory, origin, id)));
		const users = [bob, alice];
		const dir = users.map(u => [u.userId, 1] as const);
		const roster = hl.computeRosterHash(origin, users.map(u => [u.userId, 1, 'dm', 1]));
		const accounts = users.map(u => [u.userId, 1, 1, hl.sha384(u.inbox.publicKey), 1, hl.T(origin, 'device', [[u.deviceId, hl.hashStructure(u.cert), 'active']])]);
		const access = hl.computeAccessHash(origin, roster, dir, accounts, [], false, 1);
		const hdr: hl.EpochHeader = [rawId, 1, zeroHash, 1, 'genesis', dir, roster, access, hl.computeEpochCommit(ek, origin, rawId, 1, zeroHash, roster, access), alice.deviceId, 1];
		const envelopes = await Promise.all(users.map(u => hl.wrapKey(origin, u.inbox.publicKey, ek, ['epoch-key', hl.hashStructure(hdr), 'account', u.userId, 1])));
		const commit = hl.buildEpochCommit(origin, hdr, zeroHash, users.map((u, i) => ['account', u.userId, 1, hl.hashStructure(envelopes[i])]), alice.dk.secretKey);
		epochHash = hl.hashStructure(commit);
		await dm.sendRequest('bob', signedDmRequest(origin, bob, 'alice'));
		await dm.commit('alice', 'bob', { expectedParent: hl.toBase64Url(zeroHash), expectedAccessRev: 0, opId: randomUUID(), commit: pack(commit),
			envelopes: users.map((u, i) => ({ recipientId: u.userId, envelope: pack(envelopes[i]) })) });
		const disclosed = await uploadAttachment(attachment, 'selected evidence attachment');
		const undisclosed = await uploadAttachment(undisclosedAttachment, 'undisclosed attachment');
		cachedFrame = disclosed.frame;
		for (const actor of [alice, bob, alice, alice, bob]) {
			messages.push(await send(actor, 'message ' + messages.length, null, messages.length === 1 ? [disclosed, undisclosed] : []));
		}
		await send(alice, null, messages[2].message.id);
		await send(bob, null, messages[4].message.id);
	});
	afterAll(async () => {
		if (db.isInitialized) await db.destroy();
		if (pg.isInitialized) { await pg.query('DROP SCHEMA "' + schema + '" CASCADE'); await pg.destroy(); }
		vi.unstubAllEnvs(); vi.unstubAllGlobals();
		if (keyDir) await rm(keyDir, { recursive: true, force: true });
	});

	it('delivers appeal notices to full sessions and ordinary account events to both session types', async () => {
		const subscriber = new EventEmitter();
		const user = { id: alice.userId };
		const token = db.manager.create(MiAccessToken, { userId: user.id, permission: ['read:account'] });
		const sendToSession = vi.fn();
		const sendToApp = vi.fn();
		const session = new MainChannel({ id: 'session', connection: { user, token: null, subscriber, sendMessageToWs: sendToSession } as never }, chat, {} as never);
		const app = new MainChannel({ id: 'app', connection: { user, token, subscriber, sendMessageToWs: sendToApp } as never }, chat, {} as never);
		const notice: MainEventTypes['heartlinkAppealNotice'] = { reportId: 'report', appealId: 'appeal', convId, accusedConvSeqs: ['2'], allowedWindow: ['2'], maxAppealMessages: 1, deadlineAt: null };
		const update: MainEventTypes['registryUpdated'] = { key: 'key', value: 'value' };
		const channel = `mainStream:${user.id}`;
		try {
			await session.init({});
			await app.init({});
			subscriber.emit(channel, { type: 'heartlinkAppealNotice', body: notice });
			const request = { encryptionVersion: 0, text: 'private request', fromUserId: bob.userId, toUserId: user.id };
			subscriber.emit(channel, { type: 'newChatMessage', body: request });
			subscriber.emit(channel, { type: 'chatHistoryChanged', body: { userId: bob.userId } });
			subscriber.emit(channel, { type: 'registryUpdated', body: update });
			expect(sendToSession.mock.calls).toEqual([
				['channel', { id: 'session', type: 'heartlinkAppealNotice', body: notice }],
				['channel', { id: 'session', type: 'newChatMessage', body: request }],
				['channel', { id: 'session', type: 'chatHistoryChanged', body: { userId: bob.userId } }],
				['channel', { id: 'session', type: 'registryUpdated', body: update }],
			]);
			expect(sendToApp).toHaveBeenCalledExactlyOnceWith('channel', { id: 'app', type: 'registryUpdated', body: update });
		} finally {
			session.dispose();
			app.dispose();
		}
	});

	it('exports both Heartlink agent permissions from misskey-js', () => {
		expect(permissions).toContain(agentRead);
		expect(permissions).toContain(agentWrite);
	});

	it('freezes all positions and verifies both parties, privacy, reply rights, replay and erasure', async () => {
		vi.spyOn(notifier, 'fetchEMailRecipients').mockResolvedValue([]);
		vi.spyOn(notifier, 'fetchWebhookRecipients').mockResolvedValue([]);
		const mainId = messages[0].message.id;
		const req = { userId: 'alice', convId, messageId: mainId, requestId: randomUUID(), deviceId: bob.deviceId, expiresAt: Date.now() + 60000 };
		const prepareSig = hl.hybridSign(origin, 'case-device', ['bob', bob.deviceId, 'prepare', req.expiresAt, ['alice', convId, mainId, req.requestId]], bob.dk.secretKey);
		const report = new ReportEndpoint({ getUser: async (id: string) => ({ id }) } as never, { isAdministrator: async () => false } as never, legacy, cases);
		const reporter = { id: 'bob' } as never;
		const prepare = { ...req, operation: 'prepare', encryptionVersion: 1, signature: pack(prepareSig) };
		await expect(report.exec({ ...prepare, comment: 'outer note' }, reporter, null)).rejects.toMatchObject({ code: 'INVALID_HEARTLINK_REQUEST' });
		const bundle = await report.exec(prepare, reporter, null) as Awaited<ReturnType<typeof cases.prepare>>;
		const canary = randomUUID();
		const submittedCase: { appealId?: string } = {};

		async function submit(actor: Actor, indices: number[], version: number | undefined, tamper?: string, supplement = false) {
			const initial = actor === bob;
			const round = initial ? 0 : supplement ? 2 : 1;
			const requestId = randomUUID();
			const binding = [1, origin, bundle.caseKeyId, bundle.reportId, rawId, mainId, actor.userId, initial ? 'reporter' : 'respondent', initial ? 'report' : supplement ? 'supplement' : 'appeal', round, requestId];
			const openings = await Promise.all(indices.map(opening));
			if (tamper) {
				const changed = structuredClone(openings.at(-1)!);
				if (tamper === 'timestamp') (changed[1] as unknown as hl.Cbor[])[8] = 0;
				if (tamper === 'signature') changed[0][5][1][0] ^= 1;
				if (tamper === 'body') changed[0][1][2][0] ^= 1;
				openings[openings.length - 1] = changed;
			}
			const secret = hl.randomBytes(32);
			const envelope = await hl.wrapKey(origin, hl.fromBase64Url(bundle.casePublicKey), secret, ['case-key', binding]);
			const ciphertext = [envelope, await hl.seal(secret, origin, ['case-evidence', binding], hl.encodeCbor([canary, openings]))];
			return { ...req, requestId, reportId: bundle.reportId, caseKeyId: bundle.caseKeyId, appealId: submittedCase.appealId, expectedVersion: version, round, deviceId: actor.deviceId,
				chatEvidence: pack(ciphertext), signature: pack(hl.hybridSign(origin, 'case-submit', [binding, hl.hashStructure(ciphertext)], actor.dk.secretKey)) };
		}

		const initial = await submit(bob, [0], undefined);
		const { appealId: unusedAppeal, expectedVersion: unusedVersion, round: unusedRound, ...reportPayload } = initial;
		const opened = await report.exec({ ...reportPayload, encryptionVersion: 1, operation: 'submit' }, reporter, null) as Awaited<ReturnType<typeof cases.submit>>;
		const appealId = opened.appealId;
		submittedCase.appealId = appealId;
		expect(await cases.submit('bob', initial, true)).toEqual(opened);
		expect((await db.manager.findOneByOrFail(MiAbuseUserReport, { id: opened.reportId })).comment).toBe('心链私聊举报');
		expect(JSON.stringify(sent.mock.calls)).not.toContain(canary);
		expect(sent.mock.calls).toContainEqual(['mod@example.test', 'New Abuse Report', 'abuseReport', 'abuseReport']);
		expect(sent.mock.calls).toContainEqual(['abuseReport', { type: 'abuseReport' }, { excludes: [] }]);
		expect(sent.mock.calls).toContainEqual(['mod', 'heartlinkAbuseReport', { reportId: opened.reportId, state: 'open', version: 1 }]);
		for (const party of ['alice', 'bob']) {
			const rollback = new Error('restore the test fixture after exercising the actual foreign-key cascades');
			await expect(db.transaction(async tx => {
				await detachCaseActor(tx, party);
				await tx.delete(MiUser, party);
				const c = await tx.findOneByOrFail(HeartlinkAbuseCase, { reportId: opened.reportId });
				expect(party === 'alice' ? c.respondentSubject : c.reporterSubject).toMatch(/^anonymous-/);
				expect(c.compatibilityId).toBeNull();
				expect(await tx.countBy(HeartlinkCaseHold, { reportId: c.reportId, active: true })).toBe(8);
				expect(await tx.existsBy(HeartlinkAbuseAppeal, { reportId: c.reportId, state: 'open' })).toBe(true);
				throw rollback;
			})).rejects.toBe(rollback);
		}
		const notified = await cases.moderate('mod', 'notify-respondent', { ...opened, expectedVersion: opened.version, requestId: randomUUID() });
		const notification = sent.mock.calls.find(([, type]) => type === 'heartlinkAppealNotice')!;
		expect(Object.keys(notification[2]).sort()).toEqual(['reportId', 'appealId', 'convId', 'accusedConvSeqs', 'allowedWindow', 'maxAppealMessages', 'deadlineAt'].sort());
		const firstDeadline = (await db.manager.findOneByOrFail(HeartlinkAbuseAppeal, { appealId })).deadlineAt!;
		await expect(legacy.resolve([{ reportId: opened.reportId, resolvedAs: 'accept' }], { id: 'mod' } as MiUser)).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		await expect(cases.moderate('mod', 'resolve', { ...opened, expectedVersion: notified.version, requestId: randomUUID(), outcome: 'upheld' })).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		for (const mismatch of ['body', 'timestamp', 'signature']) {
			await expect(cases.submit('alice', await submit(alice, [1, 2], notified.version, mismatch), false)).rejects.toMatchObject({ code: 'TAMPERED_REJECTED' });
		}
		expect(await db.manager.countBy(HeartlinkAbuseEvidence, { submitterRole: 'respondent' })).toBe(0);
		await db.manager.update(MiUser, 'alice', { isSuspended: true });
		const challenge = { userId: 'alice', deviceId: alice.deviceId, expiresAt: Date.now() + 60000 };
		const authSig = (op: string) => pack(hl.hybridSign(origin, 'case-device', ['alice', alice.deviceId, op, challenge.expiresAt, hl.hashStructure(encodeRequest(challenge))], alice.dk.secretKey));
		const ticket = await cases.auth({ ...challenge, signature: authSig('auth') });
		expect(await cases.appealAccess('list', null, { ...challenge, ...ticket, signature: authSig('list') })).toBe('alice');
		const http = Fastify({ trustProxy: true });
		const api = new ApiCallService({} as never, { enableIpLogging: false } as never, config, {} as never, {
			authenticate: async (bearer: string | null) => bearer ? [await db.manager.findOneByOrFail(MiUser, { id: 'alice' }), null] : [null, null],
		} as never, { limit: vi.fn() } as never, { getUserPolicies: async () => ({ rateLimitFactor: 1 }) } as never, { logger: {} } as never,
		{ startSpan: (_: string, cb: () => unknown) => cb() } as never, agents);
		const blocked = vi.fn();
		const list = new appealList.default(cases);
		const listEndpoint = resolveApiEndpoint({ name: 'heartlink/abuse-appeals/list', meta: appealList.meta, params: appealList.paramDef, exec: list.exec });
		const chatEndpoint = resolveApiEndpoint({ name: 'chat/read-all', meta: readAll.meta, params: readAll.paramDef, exec: blocked });
		http.post('/list', async (q, r) => api.handleRequest(listEndpoint, q as never, r));
		http.post('/chat', async (q, r) => api.handleRequest(chatEndpoint, q as never, r));
		try {
			const socket = process.platform === 'win32' ? '\\\\.\\pipe\\hl-appeal-' + randomUUID() : join(keyDir, 'appeal.sock');
			await http.listen({ path: socket });
			const gateway = Fastify();
			gateway.post('/list', (q, r) => relayCaseRequest(socket, q, r));
			const response = await gateway.inject({ method: 'POST', url: '/list', payload: { ...challenge, ...ticket, signature: authSig('list') } });
			await gateway.close();
			expect(response.statusCode, response.statusCode === 200 ? undefined : response.body).toBe(200);
			expect(response.json()[0].appealId).toBe(opened.appealId);
			const denied = await http.inject({ method: 'POST', url: '/chat', headers: { authorization: 'Bearer existing-session' }, payload: ticket });
			expect(denied.json().error.code).toBe('YOUR_ACCOUNT_SUSPENDED');
			expect(blocked).not.toHaveBeenCalled();
		} finally { await http.close(); api.dispose(); await db.manager.update(MiUser, 'alice', { isSuspended: false }); }
		const counter = await submit(alice, [2, 1], notified.version);
		const cached = { reportId: opened.reportId, appealId, requestId: counter.requestId, index: 0, blobId: hl.toBase64Url(attachment[0]), ciphertext: hl.toBase64Url(cachedFrame) };
		await cases.uploadPart('alice', cached, false);
		await cases.uploadPart('alice', cached, false);
		const reviewed = await cases.submit('alice', counter, false);
		expect(await cases.submit('alice', counter, false)).toEqual(reviewed);
		const view = await cases.timeline('mod', opened.reportId);
		expect(view.timeline.map(r => r.status)).toEqual(['control', 'verified', 'verified', 'deleted_verified', 'undisclosed_present', 'deleted_undisclosed', 'control', 'control']);
		expect(view.timeline[1].verificationLevel).toBe('sender_body');
		expect(view.timeline[2].verificationLevel).toBe('peer_verified');
		const disclosure = view.timeline[2].disclosures[0];
		expect((await cases.casePart('mod', opened.reportId, disclosure.evidenceId, cached.blobId, 0)).ciphertext).toBe(cached.ciphertext);
		await expect(cases.casePart('bob', opened.reportId, disclosure.evidenceId, cached.blobId, 0)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		expect(view.timeline[2].disclosures[0].selectedAttachments).toEqual([[hl.toBase64Url(attachment[0]), expect.any(Number)]]);
		const selectedBlob = { convId, blobId: cached.blobId };
		const undisclosedBlob = { convId, blobId: hl.toBase64Url(undisclosedAttachment[0]) };
		const attachmentMessage = messages[1].message;
		const undisclosed = await db.manager.findOneByOrFail(HeartlinkBlob, { ...undisclosedBlob, messageId: attachmentMessage.id });
		await send(bob, null, attachmentMessage.id);
		await files.purge(new Date(Date.now() + 1000));
		expect(await db.manager.existsBy(HeartlinkCaseHold, { reportId: opened.reportId, messageId: attachmentMessage.id, active: true })).toBe(true);
		expect(await db.manager.existsBy(HeartlinkBlob, undisclosedBlob)).toBe(false);
		await expect(stat(join(keyDir, 'files', undisclosed.objectPath))).rejects.toMatchObject({ code: 'ENOENT' });
		expect((await files.get('mod', selectedBlob, 0, opened.reportId)).ciphertext).toBe(cached.ciphertext);
		expect(view.statements[0].note).toBe(canary);
		expect(view.tamperedRejections).toHaveLength(3);
		expect(JSON.stringify(view.tamperedRejections)).not.toContain(canary);
		await expect(cases.timeline('bob', opened.reportId)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		const supplement = await cases.moderate('mod', 'request-supplement', { ...opened, expectedVersion: reviewed.version, requestId: randomUUID(), supplement: 'Please clarify.' });
		const reply = await submit(alice, [], supplement.version, undefined, true);
		const completed = await cases.submit('alice', reply, false);
		expect(await cases.submit('alice', reply, false)).toEqual(completed);
		await expect(cases.moderate('mod', 'request-supplement', { ...opened, expectedVersion: completed.version, requestId: randomUUID(), supplement: 'Again' })).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		const resolved = await cases.moderate('mod', 'resolve', { ...opened, expectedVersion: completed.version, requestId: randomUUID(), outcome: 'modified' });
		expect(resolved.state).toBe('resolved');
		expect((await cases.show('alice', appealId)).outcome).toBe('modified');
		expect(await cases.assigned('mod', 10)).toMatchObject([{ reportId: opened.reportId, state: 'resolved' }]);
		await expect(legacy.update(opened.reportId, { moderationNote: canary }, { id: 'mod' } as MiUser)).rejects.toMatchObject({ code: 'HEARTLINK_CONFLICT' });
		const a = await db.manager.findOneByOrFail(HeartlinkAbuseAppeal, { appealId });
		expect(a.caseHoldUntil!.getTime()).toBeGreaterThanOrEqual(firstDeadline.getTime() + 90 * 86400000);
		const keyFile = join(keyDir, 'keys', bundle.caseKeyId);
		const backup = join(keyDir, 'restore-fixture');
		await copyFile(keyFile, backup);
		await cases.purge(new Date(a.caseHoldUntil!.getTime() + 1));
		await copyFile(backup, keyFile);
		const keyService = new HeartlinkCaseKeyService(keys);
		await expect(keyService.encrypt(bundle.caseKeyId, [], 'closed')).rejects.toMatchObject({ code: 'MATERIAL_UNAVAILABLE' });
		await keyService.recover();
		await expect(stat(keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
		expect(await db.manager.countBy(HeartlinkCaseHold, { reportId: opened.reportId })).toBe(0);
		await files.purge(new Date(Date.now() + 1000));
		expect(await db.manager.existsBy(HeartlinkBlob, selectedBlob)).toBe(false);
	});

	// Signing 570 receipts and verifying overlapping windows can take over a minute with coverage.
	it('bounds a PostgreSQL receipt prefix by ordinary messages, slots, time and missing anchors', { timeout: 120_000 }, async () => {
		const id = hl.computeDmConvId(origin, 'alice', 'mod');
		const conversationId = hl.toBase64Url(id);
		const rows: MiChatMessage[] = [];
		const base = unpack(messages[0].message.stampBody!) as hl.StampBody;
		const now = Date.now();
		let chain: Uint8Array = zeroHash;
		for (let seq = 1; seq <= 570; seq++) {
			const messageId = ids.gen();
			const kind = seq <= 60 || seq === 312 || seq === 552 ? 'message' : 'react';
			const target = kind === 'message' ? null : rows[0].id;
			const time = now - (seq < 565 ? 3 * 86400000 : 60000) + seq;
			const body = [...base] as hl.Cbor[];
			Object.assign(body, { 1: id, 2: messageId, 3: seq, 4: kind, 5: target, 8: time, 15: chain });
			const sig = keys.signControl(body);
			chain = hl.hashStructure([body, sig]);
			rows.push(db.manager.create(MiChatMessage, { ...messages[0].message, id: messageId, convId: conversationId, kind, targetId: target,
				toUserId: 'mod', convSeq: String(seq), senderCounter: String(seq), clientMsgId: randomUUID(),
				serverCreatedAt: String(time), stampBody: pack(body), serverStamp: pack(sig) }));
		}
		await db.manager.save(rows, { chunk: 40 });
		const conv = db.manager.create(HeartlinkConversation, { convId: conversationId, nextConvSeq: '571', lastReceiptHash: hl.toBase64Url(chain) });
		const window = (seq: number) => caseWindow(db.manager, keys, conv, rows[seq - 1]);
		const bounded = await window(312);
		expect(bounded.slots).toHaveLength(501);
		expect(bounded.stopReasons).toEqual(['slot_limit', 'slot_limit']);
		expect((await window(55)).stopReasons[0]).toBe('message_limit');
		expect((await window(552)).stopReasons[1]).toBe('time_limit');
		await db.manager.delete(MiChatMessage, rows[309].id);
		const truncated = await window(312);
		expect(truncated.stopReasons[0]).toBe('pruned');
		expect(truncated.slots[0]).toMatchObject({ convSeq: '310', kind: 'unavailable' });
	});

	it('authorizes a bound OAuth device, renews from a second full device and closes a revoked epoch', async () => {
		const downloadAttachment = hl.generateFileCapability();
		const downloadBlob = { convId, blobId: hl.toBase64Url(downloadAttachment[0]) };
		await send(bob, 'message with an attachment', null, [await uploadAttachment(downloadAttachment, 'agent download attachment')]);
		let grantId = randomUUID(), deviceId = randomUUID(), tokenId = randomUUID().replaceAll('-', '');
		const agent = hl.generateHybridSignKeyPair();
		const kem = hl.xwingKeyGen();
		const client = db.manager.create(MiAccessToken, { id: tokenId, userId: 'alice', token: 'agent-bearer', hash: 'agent-bearer', permission: [agentRead, agentWrite] });
		await db.manager.save(client);
		const certificate = (serial: number, at: number, mode = 'read_write') => {
			const fields = [1, origin, 'alice', 1, grantId, deviceId, agent.publicKey, kem.publicKey, tokenId, mode, 'single_conversation', [convId],
				'include_authorized_history', at, at + lease, serial];
			return pack([fields, hl.hybridSign(origin, 'delegation', fields, alice.ik.secretKey)]);
		};

		async function eventSig(cert: string | null, event = 'delegation', deviceRoot?: Uint8Array) {
			const identity = await db.manager.findOneByOrFail(HeartlinkIdentity, { userId: 'alice', status: 'active' });
			const prev = await db.manager.findOneByOrFail(HeartlinkKtLog, { leafIndex: identity.ktRef });
			const tree = new hl.SparseMerkleTree(origin, 'kt-conv');
			if (cert) tree.set(hl.smtKey(origin, 'kt-conv', rawId), [hl.T(origin, 'grant-access', [['alice', grantId, deviceId, hl.hashStructure(unpack(cert))]])]);
			const revision = identity.directoryRev + 1;
			const sec = identity.securityRev + (event === 'add-full-device' ? 0 : 1);
			const value = [...(unpack(prev.event) as hl.Cbor[][])[1]];
			value[0] = revision; value[5] = sec; value[8] = tree.root;
			if (deviceRoot) value[6] = deviceRoot;
			const fields = ['heartlink-directory-v1', event, alice.opaque, 1, revision, hl.fromBase64Url(prev.entryHash), hl.sha384(hl.domainEncode(origin, 'directory-value', [value]))];
			return { expectedDirectoryRev: identity.directoryRev, expectedSecurityRev: identity.securityRev, opId: randomUUID(),
				directorySignature: pack(hl.hybridSign(origin, 'kt-event', fields, alice.ik.secretKey)) };
		}

		const pop = async (path: string, digest: hl.Cbor) => {
			const challenge = await agents.challenge(tokenId);
			return pack([challenge.nonce, hl.hybridSign(origin, 'agent-pop', [challenge.nonce, 'POST', path, digest, tokenId, challenge.expiresAt], agent.secretKey)]);
		};
		const first = certificate(1, Date.now() - 5000);
		const e = { convId, epoch: 1, envelope: pack(await hl.wrapKey(origin, kem.publicKey, ek, ['epoch-key', epochHash, 'agent', grantId, 1])) };
		const payload = [first, [[convId, 1, e.envelope]]];
		const issue = await eventSig(first);
		const sign = (op: string, change: typeof issue, data: hl.Cbor, signer: hl.HybridPair) => pack(hl.hybridSign(origin, 'agent-management',
			['alice', op, grantId, change.opId, change.expectedDirectoryRev, change.expectedSecurityRev, data], signer));
		const issued = await agents.change('alice', { ...issue, delegationId: grantId, deviceId: alice.deviceId, signature: sign('issue', issue, payload, alice.dk.secretKey),
			delegCert: first, envelopes: [e], agentProof: await pop('heartlink/agents/issue', hl.hashStructure(payload)) }, false);
		const route = 'chat/messages/user-timeline';
		const params = { userId: 'bob' };
		const proof = await pop(route, requestDigest(params));
		await expect(agents.authorize(client, 'POST', route, { ...params, agentProof: proof })).resolves.toMatchObject({ convId });
		await expect(agents.authorize(client, 'POST', route, { ...params, agentProof: proof })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		expect((await agents.history(client, 'bob', 30)).length).toBeGreaterThan(0);
		for (const forbidden of ['chat/read-all', 'chat/messages/delete', 'chat/messages/room-timeline', 'users/report-abuse', 'heartlink/abuse-appeals/list', 'heartlink/devices/register', 'heartlink/vault/ticket']) {
			await expect(agents.authorize(client, 'POST', forbidden, {})).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		}
		const other = { userId: 'mod' };
		await expect(agents.authorize(client, 'POST', route, { ...other, agentProof: await pop(route, requestDigest(other)) })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		await expect(send(bob, 'grant requires an independent epoch')).rejects.toMatchObject({ code: 'REKEY_REQUIRED' });
		const parties = [bob, alice];
		const revisions = parties.map(u => [u.userId, u === alice ? 2 : 1] as const);
		const roster = hl.computeRosterHash(origin, parties.map(u => [u.userId, 1, 'dm', 1]));
		const access = hl.computeAccessHash(origin, roster, revisions, parties.map(u => [u.userId, 1, 1, hl.sha384(u.inbox.publicKey), u === alice ? 2 : 1,
			hl.T(origin, 'device', [[u.deviceId, hl.hashStructure(u.cert), 'active']])]), [['alice', grantId, deviceId, hl.hashStructure(unpack(first))]], false, 1);
		const parent = epochHash;
		currentKey = hl.randomBytes(32); liveEpoch = 2;
		const header: hl.EpochHeader = [rawId, 2, parent, 1, 'rekey', revisions, roster, access, hl.computeEpochCommit(currentKey, origin, rawId, 2, parent, roster, access), alice.deviceId, 1];
		const recipients = [...parties.map(u => ({ id: u.userId, key: u.inbox.publicKey, kind: 'account' })), { id: grantId, key: kem.publicKey, kind: 'agent' }];
		const seals = await Promise.all(recipients.map(r => hl.wrapKey(origin, r.key, currentKey, ['epoch-key', hl.hashStructure(header), r.kind, r.id, 1])));
		const commit = hl.buildEpochCommit(origin, header, zeroHash, recipients.map((r, i) => [r.kind, r.id, 1, hl.hashStructure(seals[i])]), alice.dk.secretKey);
		const conv = await db.manager.findOneByOrFail(HeartlinkConversation, { convId });
		await dm.commit('alice', 'bob', { commit: pack(commit), opId: randomUUID(), expectedParent: hl.toBase64Url(parent), expectedAccessRev: conv.accessRev,
			envelopes: recipients.map((r, i) => ({ recipientId: r.id, envelope: pack(seals[i]) })) });
		epochHash = hl.hashStructure(commit); counters.clear();
		const wire = await hl.encryptMessageWire(origin, currentKey, [1, 1, rawId, 2, epochHash, 'message', null, 'alice', deviceId, grantId, hl.randomBytes(16), 0, null, null],
			[['signed agent reply', null], [], null], [], agent.secretKey);
		const body = { encryptionVersion: 1, wire: pack(wire), toUserId: 'bob', expectedEpochHash: hl.toBase64Url(epochHash) };
		await agents.authorize(client, 'POST', 'chat/messages/create-to-user', { ...body, agentProof: await pop('chat/messages/create-to-user', requestDigest(body)) });
		expect((await dm.send('alice', 'bob', body, 'message', null, false, client)).delegationId).toBe(grantId);

		const http = createServer();
		const server = new WebSocketServer({ server: http });
		const bus = new EventEmitter();
		server.on('connection', ws => { void listenAgent(ws, bus, agents, client, convId, 'bob', Date.now() + 60000); });
		await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
		const ws = new WebSocket('ws://127.0.0.1:' + (http.address() as AddressInfo).port);
		const response = () => new Promise<{ type: string; body: Record<string, unknown> }>(resolve => ws.once('message', raw => resolve(JSON.parse(raw.toString()))));
		try {
			await new Promise<void>(resolve => ws.once('open', resolve));
			const connected = response();
			ws.send(JSON.stringify({ type: 'connect', body: { channel: 'chatUser', id: 'dm', params: { otherId: 'bob' }, pong: true } }));
			expect((await connected).type).toBe('connected');
			for (const frame of [{ type: 'ch', body: { id: 'dm', type: 'read' } }, { type: 'connect', body: { channel: 'chatRoom', id: 'room', params: {} } }]) {
				const rejected = response();
				ws.send(JSON.stringify(frame));
				expect((await rejected).body.code).toBe('SCOPE_DENIED');
			}
			expect((await db.manager.findOneByOrFail(MiChatMessage, { id: messages[1].message.id })).reads).toEqual([]);
		} finally { ws.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); http.close(); }
		const second = hl.generateHybridSignKeyPair();
		const clock = Date.now();
		const fields = ['alice', 1, 'second-full', 'full', second.publicKey, hl.xwingKeyGen().publicKey, clock - 1000, clock + lease, 1];
		const cert = [fields, hl.hybridSign(origin, 'device', fields, alice.ik.secretKey)];
		const deviceRoot = hl.T(origin, 'device', [[alice.deviceId, hl.hashStructure(alice.cert), 'active'], ['second-full', hl.hashStructure(cert), 'active']]);
		const addition = await eventSig(first, 'add-full-device', deviceRoot);
		await directory.change('alice', addition, { kind: 'register-device', deviceCert: pack(cert), proofOfPossession:
			pack(hl.hybridSign(origin, 'device-possession', ['alice', 1, 'second-full', addition.opId, hl.hashStructure(cert)], second.secretKey)) });
		const renewedCert = certificate(2, Date.now());
		const revision = await eventSig(renewedCert);
		const renewal = { ...revision, delegationId: grantId, deviceId: 'second-full', expectedSerial: 1, delegCert: renewedCert,
			signature: sign('renew', revision, [renewedCert, []], second.secretKey) };
		const renewed = await agents.change('alice', renewal, true);
		expect(renewed.serial).toBe(2); expect(renewed.expiresAt).toBeGreaterThan(issued.expiresAt);
		expect(await agents.change('alice', renewal, true)).toMatchObject({ serial: 2 });
		const handle = issued.refreshHandle!;
		const refreshed = await agents.refresh(tokenId, handle, await pop('heartlink/agents/token-refresh', hl.hashStructure(handle)));
		expect(refreshed.expiresAt).toBe(renewed.expiresAt);
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(renewed.expiresAt + 1);
			await expect(agents.refresh(tokenId, refreshed.refreshHandle, await pop('heartlink/agents/token-refresh', hl.hashStructure(refreshed.refreshHandle)))).rejects.toMatchObject({ code: 'DELEGATION_EXPIRED' });
		} finally { vi.useRealTimers(); }
		const proofBefore = await kt.get('alice', 'bob', convId);
		const commitment = (unpack(proofBefore.signedHead) as hl.Cbor[][])[0];
		const revoke = await eventSig(null);
		await agents.revoke('alice', { ...revoke, delegationId: grantId, deviceId: 'second-full', signature: sign('revoke', revoke, [2], second.secretKey) });
		expect((await db.manager.findOneByOrFail(HeartlinkConversation, { convId })).pendingRekey).toBe(true);
		await expect(send(bob, 'requires a new epoch')).rejects.toMatchObject({ code: 'REKEY_REQUIRED' });
		await expect(agents.streamAccess({ ...client, token: refreshed.accessToken } as MiAccessToken, convId)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
		await expect(agents.change('alice', renewal, true)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
		await expect(agents.refresh(tokenId, refreshed.refreshHandle, 'invalid')).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });

		const names = ['cf', 'vercel'] as const;
		const engines = new Map<string, KtWitnessEngine>();
		const witnessKeys = new Map<string, hl.HybridPair>();
		vi.stubEnv('HEARTLINK_WITNESS_SET_ID', 'dual');
		for (const node of names) {
			const signing = hl.generateHybridSignKeyPair(); witnessKeys.set(node, signing.publicKey);
			vi.stubEnv('HEARTLINK_WITNESS_' + node.toUpperCase() + '_KEY', pack(signing.publicKey));
			vi.stubEnv('HEARTLINK_VAULT_' + node.toUpperCase() + '_URL', 'https://' + node + '.test');
			engines.set(node + '.test', new KtWitnessEngine({ nodeId: node, origin, logId: 'heartlink-directory-v1', setId: 'dual',
				keyId: keys.directoryKeyId, directoryKey: unpack(keys.publicKeys().directory) as hl.HybridPair, witnessSecret: signing.secretKey }, store()));
		}
		let lostRace = true;
		let submissions = 0;
		vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
			const response = await engines.get(url.hostname)!.fetch(new Request(url, init));
			if (url.pathname.endsWith('/submit-sth')) {
				submissions++;
				if (lostRace && response.ok) {
					// Simulate another worker submitting the same prefix immediately before ours.
					lostRace = false;
					return new Response(null, { status: 400 });
				}
			}
			return response;
		});
		const [requestA, requestB] = await Promise.all([0, 1].map(() => kt.witnessed(async () => proofBefore)));
		expect(requestA.evidence.witnesses).toEqual(requestB.evidence.witnesses);
		expect(submissions).toBe(2 * Math.ceil(proofBefore.treeSize / 4));
		const [current, own] = await Promise.all([
			kt.get('alice', 'bob', convId, proofBefore.treeSize),
			directory.directory('alice'),
		]);
		expect(own.kt.convProof).toBeNull();
		expect(own.kt.witnesses).toEqual(current.witnesses);
		expect(lostRace).toBe(false);
		// A newer head won the race. Regenerate the proof, never reuse the old snapshot.
		const read = vi.fn().mockResolvedValueOnce(proofBefore).mockResolvedValueOnce(current);
		expect((await kt.witnessed(read)).result.signedHead).toBe(current.signedHead);
		expect(read).toHaveBeenCalledTimes(2);
		const head = (unpack(current.signedHead) as hl.Cbor[][])[0];
		const p = unpack(current.accountProof) as hl.SmtProof;
		expect(hl.verifySmtProof(origin, 'kt-account', p[1], p[2], p, head[3] as Uint8Array)).toBe(true);
		const specific = unpack(current.convProof!) as hl.SmtProof;
		expect(hl.verifySmtProof(origin, 'kt-conv', specific[1], null, specific, (p[2] as hl.Cbor[])[8] as Uint8Array)).toBe(true);
		const activeProof = unpack(proofBefore.convProof!) as hl.SmtProof;
		expect(activeProof[2]).not.toBeNull();
		const inc = unpack(current.inclusionProof) as [string, number, number, hl.Cbor[], Uint8Array[]];
		expect(hl.verifyInclusionProof(origin, 'kt-log', inc[3], inc[2], inc[1], inc[4], head[2] as Uint8Array)).toBe(true);
		const path = unpack(current.consistencyProof) as [string, number, number, Uint8Array[]];
		expect(hl.verifyConsistencyProof(path[1], path[2], commitment[2] as Uint8Array, head[2] as Uint8Array, path[3])).toBe(true);
		expect(current.witnesses).toHaveLength(2);
		await expect(files.get('alice', downloadBlob, 0, undefined, { ...client, token: refreshed.accessToken } as MiAccessToken)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
		grantId = randomUUID(); deviceId = randomUUID(); tokenId = randomUUID().replaceAll('-', '');
		const readCert = certificate(1, Date.now(), 'read_only');
		const readIssue = await eventSig(readCert);
		const readPayload = [readCert, []];
		const consent = await agents.consent('alice', [agentRead], { ...readIssue, delegationId: grantId, deviceId: alice.deviceId, delegCert: readCert,
			signature: sign('issue', readIssue, readPayload, alice.dk.secretKey), agentProof: await pop('heartlink/agents/issue', hl.hashStructure(readPayload)) }, 'reader', randomUUID());
		const reader = await db.manager.findOneByOrFail(MiAccessToken, { id: consent.tokenBindingId });
		await expect(agents.authorize(reader, 'POST', route, { ...params, agentProof: await pop(route, requestDigest(params)) })).resolves.toMatchObject({ convId });
		await expect(agents.authorize(reader, 'POST', 'chat/messages/create-to-user', { ...body, agentProof: await pop('chat/messages/create-to-user', requestDigest(body)) })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		const cancellation = await eventSig(null);
		await agents.revokeToken(reader, { ...cancellation, delegationId: grantId, deviceId: alice.deviceId, signature: sign('revoke', cancellation, [1], alice.dk.secretKey) });
		expect(await db.manager.existsBy(MiAccessToken, { id: reader.id })).toBe(false);
		const removed = await kt.get('alice', 'bob', convId);
		expect((unpack(removed.convProof!) as hl.SmtProof)[2]).toBeNull();
		grantId = randomUUID(); deviceId = randomUUID(); tokenId = randomUUID().replaceAll('-', '');
		const lastCert = certificate(1, Date.now(), 'read_only');
		const lastIssue = await eventSig(lastCert);
		const rescuePayload = [lastCert, []];
		await agents.consent('alice', [agentRead], { ...lastIssue, delegationId: grantId, deviceId: alice.deviceId, delegCert: lastCert,
			signature: sign('issue', lastIssue, rescuePayload, alice.dk.secretKey), agentProof: await pop('heartlink/agents/issue', hl.hashStructure(rescuePayload)) }, 'cancelled reader', randomUUID());
		const cancelled = await db.manager.findOneByOrFail(MiAccessToken, { id: tokenId });
		await agents.revokeToken(cancelled);
		expect((await agents.list('alice')).find(g => g.delegationId === grantId)).toMatchObject({ revoked: true, awaitingSignedRevocation: true });
		await expect(kt.get('alice', 'bob', convId)).rejects.toMatchObject({ code: 'WITNESS_UNAVAILABLE' });
		const reconcile = await eventSig(null);
		await agents.revoke('alice', { ...reconcile, delegationId: grantId, deviceId: alice.deviceId, signature: sign('revoke', reconcile, [1], alice.dk.secretKey) });
		expect((await kt.get('alice', 'bob', convId)).witnesses).toHaveLength(2);
		vi.stubGlobal('fetch', async () => { throw new Error('Witness offline'); });
		await expect(kt.get('alice', 'bob', convId)).rejects.toMatchObject({ code: 'WITNESS_UNAVAILABLE' });
		await expect(directory.listOwnDevices('alice')).resolves.toEqual(own.devices);
		await expect(directory.listOwnDevices('missing')).rejects.toMatchObject({ code: 'UPGRADE_REQUIRED' });
		for (const fresh of current.witnesses) {
			const [body, sig] = unpack(fresh) as [hl.Cbor[], hl.HybridPair];
			expect(hl.sameCbor(body[4], hl.hashStructure(head))).toBe(true);
			expect(hl.hybridVerify(origin, 'kt-fresh', body, sig, witnessKeys.get(String(body[1]))!)).toBe(true);
		}
	});
});
