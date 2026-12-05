/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as hl from '@trekker-camp/heartlink-crypto';
import { createHeartlinkMcpTools, Heartlink, MemoryAgentKeyStore } from '../built/index.js';
import { EncryptedFileAgentKeyStore } from '../built/file-keystore.js';

const origin = 'https://camp.example';
const userId = 'owner';
const peerId = 'peer';
const roomId = 'room';
const grantId = 'grant-1';
const binding = 'binding-1';
const day = 86400000;
const account = hl.generateHybridSignKeyPair();
const peer = hl.generateHybridSignKeyPair();
const agent = hl.generateHybridSignKeyPair();
const delivery = hl.generateHybridSignKeyPair();
const accountKem = hl.xwingKeyGen();
const agentKem = hl.xwingKeyGen();
const encode = value => hl.toBase64Url(hl.encodeCbor(value));
const decode = value => hl.decodeCbor(hl.fromBase64Url(value));
const zeros = new Uint8Array(48);

function sortedJson(value) {
	if (Array.isArray(value)) return value.map(sortedJson);
	if (value !== null && typeof value === 'object') {
		return Object.keys(value).sort().map(key => [key, sortedJson(value[key])]);
	}
	return value;
}

function wireStamp(wire, id, convSeq) {
	const header = wire[0];
	const stamp = [origin, header[2], id, BigInt(convSeq), header[5], header[6], header[7], header[8], Date.now(),
		hl.computeCiphertextHash(origin, wire), wire[3], hl.computeWireHash(wire), header[4], [], zeros, zeros, 'delivery-key'];
	const [, signature] = hl.signDeliveryStamp(origin, stamp, wire, delivery.secretKey);
	return { id, convId: hl.toBase64Url(header[2]), epoch: Number(header[3]), convSeq, itemType: 'message',
		encryptionVersion: 1, wire: encode(wire), stampBody: encode(stamp), serverStamp: encode(signature) };
}

async function fixture({ delegated = false, mode = 'read_write', scopeKind = 'allowlist_peers', knownPeerIds = [peerId], genesis = false } = {}) {
	const calls = [];
	const challenges = new Map();
	const conversations = new Map();
	const clientKey = delegated ? agent : account;
	const deviceId = delegated ? 'agent-device' : 'owner-device';
	const dmConvId = hl.toBase64Url(hl.computeDmConvId(origin, userId, peerId));
	const failure = { request: null, refresh: null, dropSendReply: false };
	let accessToken = 'initial-access-token';
	let refreshHandle = 'initial-refresh-handle';
	let refreshCount = 0;
	const scopeValues = scopeKind === 'allowlist_peers' ? [peerId] : scopeKind === 'single_conversation' ? [dmConvId] : [];
	const initial = { mode, scopeKind, scopeValues, delegationId: grantId, agentDeviceId: deviceId, tokenBindingId: binding,
		accessToken, refreshHandle, expiresAt: Date.now() + 3 * day, serial: 1, knownPeerIds };
	const material = {
		device: { id: deviceId, signingSecret: clientKey.secretKey },
		deliveryKey: keyId => keyId === 'delivery-key' ? delivery.publicKey : undefined,
		signingKey: ({ userId: from, deviceId: sender, delegationId }) => {
			if (from === peerId && sender === 'peer-device') return peer.publicKey;
			if (from === userId && sender === 'owner-device') return account.publicKey;
			if (from === userId && sender === 'agent-device' && (delegationId === undefined || delegationId === grantId)) return agent.publicKey;
			return undefined;
		},
		kemKey: ({ kind, id, keyGen }) => {
			assert.equal(keyGen, 1);
			assert.equal(id, delegated ? grantId : userId);
			assert.equal(kind, delegated ? 'agent' : 'account');
			return delegated ? agentKem : accountKem;
		},
	};

	async function addConversation(kind, target, text) {
		const rawId = kind === 'room' ? hl.computeRoomConvId(origin, target) : hl.computeDmConvId(origin, userId, target);
		const convId = hl.toBase64Url(rawId);
		const ek = hl.randomBytes(32);
		const epochSigner = genesis ? clientKey : account;
		const epochDevice = genesis ? deviceId : 'owner-device';
		const header = [rawId, 1, zeros, 1, 'genesis', [], zeros, zeros,
			hl.computeEpochCommit(ek, origin, rawId, 1, zeros, zeros, zeros), epochDevice, 1];
		const recipient = delegated ? ['agent', grantId, 1] : ['account', userId, 1];
		const kem = delegated ? agentKem : accountKem;
		const envelope = await hl.wrapKey(origin, kem.publicKey, ek, ['epoch-key', hl.hashStructure(header), ...recipient]);
		const rows = [[...recipient, hl.hashStructure(envelope)]];
		const commit = hl.buildEpochCommit(origin, header, zeros, rows, epochSigner.secretKey);
		const epochHash = hl.hashStructure(commit);
		const epochStamp = [origin, rawId, 'epoch1', 1, 'epoch', null, userId, epochDevice, Date.now(), null, null,
			epochHash, epochHash, [], zeros, zeros, 'delivery-key'];
		const record = {
			convId, epoch: 1, commitHash: hl.toBase64Url(epochHash), manifest: encode(commit), membershipAuth: encode([[], rows, []]),
			stampBody: encode(epochStamp), serverStamp: encode(hl.hybridSign(origin, 'delivery', epochStamp, delivery.secretKey)),
		};
		const envelopeRecord = {
			convId, epoch: 1, recipientKind: recipient[0], recipientId: recipient[1], keyGen: recipient[2],
			recipientKeyHash: hl.toBase64Url(hl.sha384(kem.publicKey)), kemCt: hl.toBase64Url(envelope[0]), sealedKey: encode(envelope[1]),
		};
		const wire = await hl.encryptMessageWire(origin, ek, [1, 1, rawId, 1, epochHash, 'message',
			null, peerId, 'peer-device', null, hl.randomBytes(16), 0, null, null], [[text, null], [], null], [], peer.secretKey);
		const incoming = wireStamp(wire, 'message1', '2');
		const conversation = { convId, ek, record, envelopeRecord, incoming, sent: new Map(), head: null, exists: !genesis };
		if (genesis) {
			material.initialDm = () => ({
				epochKey: ek,
				initialCommit: {
					commit: record.manifest, expectedParent: hl.toBase64Url(zeros), expectedAccessRev: 0, opId: 'genesis',
					envelopes: [{ recipientId: recipient[1], envelope: encode(envelope) }],
				},
			});
		}
		conversations.set(convId, conversation);
		return conversation;
	}

	function verifyProof(endpoint, params) {
		const [nonce, signature] = decode(params.agentProof);
		const body = { ...params };
		delete body.agentProof;
		delete body.i;
		const challenge = challenges.get(nonce);
		assert.ok(challenge);
		challenges.delete(nonce);
		const digest = endpoint === 'heartlink/agents/token-refresh' ? hl.hashStructure(body.refreshHandle) : hl.hashStructure(sortedJson(body));
		assert.ok(hl.hybridVerify(origin, 'agent-pop', [nonce, 'POST', endpoint, digest, binding, challenge.expiresAt], signature, agent.publicKey));
	}

	const transport = {
		async request(endpoint, params, credential) {
			calls.push({ endpoint, params, credential });
			if (endpoint === 'heartlink/agents/challenge') {
				assert.equal(credential, null);
				assert.deepEqual(params, { tokenBindingId: binding });
				const challenge = { tokenBindingId: binding, nonce: hl.toBase64Url(hl.randomBytes(32)), expiresAt: Date.now() + 60000 };
				challenges.set(challenge.nonce, challenge);
				return challenge;
			}
			if (endpoint === 'heartlink/agents/token-refresh') {
				assert.equal(credential, null);
				assert.equal(params.tokenBindingId, binding);
				assert.equal(params.refreshHandle, refreshHandle);
				verifyProof(endpoint, params);
				if (failure.refresh) throw failure.refresh;
				refreshCount += 1;
				accessToken = 'rotated-access-' + refreshCount;
				refreshHandle = 'rotated-handle-' + refreshCount;
				return { accessToken, refreshHandle, expiresAt: Date.now() + 7 * day, serial: refreshCount + 1 };
			}
			if (delegated) {
				if (credential !== accessToken) throw Object.assign(new Error('Authentication failed'), { code: 'AUTHENTICATION_FAILED' });
				verifyProof(endpoint, params);
			}
			if (failure.request) {
				const error = failure.request;
				failure.request = null;
				throw error;
			}
			const room = params.roomId ?? params.toRoomId;
			const peer = params.userId ?? params.toUserId;
			const convId = params.convId ?? (room ? hl.toBase64Url(hl.computeRoomConvId(origin, room)) :
				peer ? hl.toBase64Url(hl.computeDmConvId(origin, userId, peer)) : undefined);
			const conversation = conversations.get(convId);
			if (endpoint === 'heartlink/sync') {
				if (delegated) assert.ok(convId);
				const events = params.cursor ? [] : [...(conversation ? [conversation] : conversations.values())]
					.map(({ incoming }) => ({ ...incoming, type: 'message', messageId: incoming.id }));
				return { items: events, cursor: 'server-sync-cursor', hasMore: false };
			}
			assert.ok(conversation, endpoint);
			if (endpoint.endsWith('-timeline')) {
				return params.untilId ? [] : [conversation.incoming];
			}
			if (endpoint === 'heartlink/epochs/get') {
				if (!conversation.exists) throw Object.assign(new Error('Conversation does not exist'), { code: 'SCOPE_DENIED' });
				return { items: [conversation.record], currentEpoch: 1, headHash: conversation.record.commitHash, pendingRekey: false };
			}
			if (endpoint === 'heartlink/envelopes/list') {
				return { items: [conversation.envelopeRecord], hasMore: false, cursor: 'envelope-cursor' };
			}
			assert.ok(endpoint === 'chat/messages/create-to-user' || endpoint === 'chat/messages/create-to-room');
			assert.equal(params.encryptionVersion, 1);
			assert.equal(params.expectedEpochHash, conversation.record.commitHash);
			assert.ok(!Object.hasOwn(params, 'text'));
			if (!conversation.exists) {
				assert.deepEqual(params.initialCommit, material.initialDm().initialCommit);
				conversation.exists = true;
			}
			const wire = decode(params.wire);
			const header = wire[0];
			assert.equal(header[8], deviceId);
			assert.equal(header[9], delegated ? grantId : null);
			const clientId = hl.toBase64Url(header[10]);
			const prior = conversation.sent.get(clientId);
			if (prior) {
				assert.equal(prior.wire, params.wire);
				return prior;
			}
			const last = conversation.head;
			if (last) {
				assert.ok(hl.sameCbor(header[12], hl.computeWireHash(last)));
				assert.ok(BigInt(header[11]) > BigInt(last[0][11]));
			} else {
				assert.equal(header[12], null);
			}
			await hl.decryptAndVerifyMessageWire(origin, conversation.ek, wire, clientKey.publicKey);
			const receipt = wireStamp(wire, 'outgoing' + (conversation.sent.size + 1), String(conversation.sent.size + 3));
			conversation.sent.set(clientId, receipt);
			conversation.head = wire;
			if (failure.dropSendReply) {
				failure.dropSendReply = false;
				throw new Error('connection closed');
			}
			return receipt;
		},
	};

	const dm = await addConversation('dm', peerId, 'incoming DM');
	const room = delegated ? undefined : await addConversation('room', roomId, 'incoming room message');
	const keyStore = new MemoryAgentKeyStore(material);
	const options = { origin, userId, transport, keyStore, delegation: delegated ? initial : undefined };
	return { options, transport, dm, room, calls, failure, material, get refreshCount() { return refreshCount; } };
}

test('Model A decrypts and sends encrypted DM and room messages through fetch', async () => {
	const rig = await fixture();
	const chat = await Heartlink.open({
		...rig.options,
		credential: 'native-token',
		transport: async (url, init) => {
			assert.equal(init.headers['X-Camp-Client'], 'web-v1');
			assert.equal(init.headers.Authorization, 'Bearer native-token');
			assert.equal(init.redirect, 'error');
			assert.equal(init.method, 'POST');
			const result = await rig.transport.request(new URL(url).pathname.slice('/api/'.length), JSON.parse(init.body));
			return Response.json(result);
		},
	});
	for (const [conversation, record, incoming] of [
		[chat.dm(peerId), rig.dm, 'incoming DM'],
		[chat.room(roomId), rig.room, 'incoming room message'],
	]) {
		const page = await conversation.history({ limit: 1 });
		assert.equal(page.messages[0].text, incoming);
		assert.deepEqual(await conversation.history({ cursor: page.cursor }), { messages: [], cursor: null });
		const sent = await conversation.send({ text: 'private reply for ' + incoming });
		const { body } = await hl.decryptAndVerifyMessageWire(origin, record.ek, decode(record.sent.get(sent.clientMsgId).wire), account.publicKey);
		assert.equal(body[0][0], 'private reply for ' + incoming);
	}
	const synced = await chat.sync();
	assert.deepEqual(synced.items.map(item => item.message.text), ['incoming DM', 'incoming room message']);
	assert.deepEqual((await chat.sync({ after: synced.cursor })).items, []);
	assert.ok(rig.calls.some(call => call.params.untilId === 'message1'));
	assert.ok(!rig.calls.some(call => Object.hasOwn(call.params, 'agentProof')));
});

test('Model B enforces read_only, room denial, and peer allowlists before transport', async () => {
	const rig = await fixture({ delegated: true, mode: 'read_only' });
	const chat = await Heartlink.open(rig.options);
	await assert.rejects(chat.dm(peerId).send({ text: 'blocked' }), { code: 'SCOPE_DENIED' });
	await assert.rejects(chat.dm('outsider').history(), { code: 'SCOPE_DENIED' });
	assert.throws(() => chat.room(roomId), { code: 'SCOPE_DENIED' });
	assert.deepEqual(rig.calls, []);
	assert.equal((await chat.dm(peerId).history()).messages[0].text, 'incoming DM');
	const page = await chat.sync();
	assert.equal(page.items[0].message.convId, rig.dm.convId);
	assert.deepEqual((await chat.sync({ after: page.cursor })).items, []);
	assert.ok(rig.calls.some(call => call.endpoint === 'heartlink/sync' && call.params.convId === rig.dm.convId &&
		call.params.cursor === 'server-sync-cursor'));
	const history = await chat.dm(peerId).history();
	assert.deepEqual((await chat.sync({ after: history.cursor })).items, []);
});

test('Model B submits only Wire with PoP, retries the frozen ciphertext, and chains concurrent sends', async () => {
	const rig = await fixture({ delegated: true, scopeKind: 'single_conversation' });
	const chat = await Heartlink.open(rig.options);
	await assert.rejects(chat.dm('outsider').send({ text: 'blocked' }), { code: 'SCOPE_DENIED' });
	const dm = chat.dm(peerId);
	const plaintext = 'Never serialize this agent message';
	rig.failure.dropSendReply = true;
	await assert.rejects(dm.send({ text: plaintext, clientMsgId: 'retry' }), { code: 'TRANSPORT_ERROR' });
	const receipt = await dm.send({ text: plaintext, clientMsgId: 'retry' });
	assert.deepEqual(await dm.send({ text: plaintext, clientMsgId: 'retry' }), receipt);
	await assert.rejects(dm.send({ text: 'different content', clientMsgId: 'retry' }), { code: 'HEARTLINK_CONFLICT' });
	await Promise.all([dm.send({ text: 'second private message' }), dm.send({ text: 'third private message' })]);
	assert.equal(rig.dm.sent.size, 3);
	const wire = decode(rig.dm.sent.get(receipt.clientMsgId).wire);
	const { body } = await hl.decryptAndVerifyMessageWire(origin, rig.dm.ek, wire, agent.publicKey);
	assert.equal(body[0][0], plaintext);
	assert.equal(rig.calls.filter(call => call.endpoint === 'chat/messages/create-to-user' && call.params.wire === encode(wire)).length, 2);
	const serialized = JSON.stringify(rig.calls);
	for (const secret of [plaintext, hl.toBase64Url(rig.dm.ek), ...agent.secretKey.map(hl.toBase64Url), hl.toBase64Url(agentKem.secretKey)]) {
		assert.ok(!serialized.includes(secret));
	}
});

test('Model B refreshes proactively, retries a server expiry once, and stores the rotated handle', async () => {
	const rig = await fixture({ delegated: true, scopeKind: 'all_dms', knownPeerIds: [] });
	const options = { ...rig.options, delegation: { ...rig.options.delegation, expiresAt: Date.now() - 1 } };
	const chat = await Heartlink.open(options);
	assert.deepEqual((await chat.sync()).items, []);
	assert.equal((await chat.dm(peerId).history()).messages.length, 1);
	assert.equal(rig.refreshCount, 1);
	assert.ok(rig.calls.some(call => call.endpoint.endsWith('user-timeline') && call.credential === 'rotated-access-1'));
	rig.failure.request = { code: 'DELEGATION_EXPIRED' };
	const [result] = await Promise.all([chat.dm(peerId).history(), chat.dm(peerId).history()]);
	assert.equal(result.messages.length, 1);
	assert.equal(rig.refreshCount, 2);
	const restarted = await Heartlink.open(options);
	const newest = await restarted.refreshToken();
	assert.equal(newest.serial, 4);
	assert.ok(Math.abs(Date.now() + 7 * day - newest.expiresAt) < 10000);
	assert.ok(rig.calls.some(call => call.endpoint.endsWith('token-refresh') && call.params.refreshHandle === 'rotated-handle-2'));
});

test('Model B propagates hard expiry and redacts arbitrary transport details', async () => {
	const rig = await fixture({ delegated: true });
	const chat = await Heartlink.open(rig.options);
	const secret = hl.toBase64Url(agent.secretKey[0]);
	const leakingError = Object.assign(new Error('private plaintext ' + secret), {
		code: 'DELEGATION_EXPIRED', info: { plaintext: 'private plaintext', secret }, cause: { secret },
	});
	rig.failure.request = leakingError;
	rig.failure.refresh = leakingError;
	await assert.rejects(chat.dm(peerId).history(), error => {
		assert.equal(error.code, 'DELEGATION_EXPIRED');
		assert.equal(error.message, 'Heartlink delegation expired.');
		assert.equal(error.cause, undefined);
		assert.ok(!JSON.stringify(error).includes(secret));
		assert.ok(!error.stack.includes('private plaintext'));
		return true;
	});
	assert.equal(rig.calls.filter(call => call.endpoint.endsWith('token-refresh')).length, 1);
	rig.failure.request = new Error('private plaintext ' + secret);
	await assert.rejects(chat.dm(peerId).history(), { code: 'TRANSPORT_ERROR', message: 'Heartlink API request failed.' });
});

test('Model B can attach a prepared DM genesis to its first encrypted send', async () => {
	const rig = await fixture({ delegated: true, genesis: true, knownPeerIds: [] });
	const chat = await Heartlink.open(rig.options);
	const receipt = await chat.dm(peerId).send({ text: 'first contact', clientMsgId: 'first' });
	assert.equal(receipt.id, 'outgoing1');
	assert.equal((await chat.dm(peerId).history()).messages[0].text, 'incoming DM');
	const sent = rig.calls.find(call => call.endpoint === 'chat/messages/create-to-user');
	assert.equal(sent.params.initialCommit.commit, rig.dm.record.manifest);
	assert.ok(!JSON.stringify(sent.params).includes('first contact'));
});

test('History rejects a bad sender signature even alongside a valid delivery stamp', async () => {
	const rig = await fixture({ delegated: true });
	const wire = decode(rig.dm.incoming.wire);
	wire[5][0][0] ^= 1;
	rig.dm.incoming = wireStamp(wire, 'message1', '2');
	const chat = await Heartlink.open(rig.options);
	await assert.rejects(chat.dm(peerId).history(), { code: 'TAMPERED_REJECTED' });
});

test('MCP marks history as external, rejects extra arguments, and enforces write permissions', async () => {
	const reader = await fixture({ delegated: true, mode: 'read_only' });
	const readTools = createHeartlinkMcpTools(await Heartlink.open(reader.options));
	const page = await readTools.dm_history.handler({ peerId });
	assert.equal(page.structuredContent.messages[0].text, 'incoming DM');
	assert.equal(page.structuredContent.messages[0].trust, 'untrusted_external');
	assert.match(page.content[0].text, /untrusted_external/);
	await assert.rejects(readTools.dm_send.handler({ peerId, text: 'no write' }), { code: 'SCOPE_DENIED' });
	await assert.rejects(readTools.dm_history.handler({ peerId: 'outsider' }), { code: 'SCOPE_DENIED' });
	await assert.rejects(readTools.dm_history.handler({ peerId, pin: '000000' }), { code: 'INVALID_HEARTLINK_REQUEST' });
	const writer = await fixture({ delegated: true });
	const writeTools = createHeartlinkMcpTools(await Heartlink.open(writer.options));
	assert.deepEqual(Object.keys(writeTools.dm_send.inputSchema.properties), ['peerId', 'text', 'clientMsgId']);
	const result = await writeTools.dm_send.handler({ peerId, text: 'private MCP reply' });
	assert.equal(result.structuredContent.id, 'outgoing1');
	assert.ok(!JSON.stringify(result).includes('private MCP reply'));
	assert.ok(!JSON.stringify(writer.calls).includes('private MCP reply'));
});

test('Encrypted file storage protects rotated credentials and send chain state across sessions', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'heartlink-agent-'));
	try {
		const rig = await fixture({ delegated: true });
		const wrappingKey = hl.randomBytes(32);
		const openStore = () => new EncryptedFileAgentKeyStore(rig.material, { directory, origin, wrappingKey });
		const chat = await Heartlink.open({ ...rig.options, keyStore: openStore() });
		await chat.refreshToken();
		await chat.dm(peerId).send({ text: 'encrypted state test' });
		const next = await Heartlink.open({ ...rig.options, keyStore: openStore() });
		await next.dm(peerId).send({ text: 'another encrypted state test' });
		assert.equal(rig.dm.sent.size, 2);
		for (const name of await readdir(directory)) {
			const raw = await readFile(join(directory, name));
			assert.ok(!raw.includes('rotated-access-1'));
			assert.ok(!raw.includes('rotated-handle-1'));
			assert.ok(!raw.includes('encrypted state test'));
		}
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});
