/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	blindPin, hashStructure, combineAndUnblind, computeVaultConfirmMac, createVaultClientHello, decodeCbor, deriveVaultResetAuthKey, encodeCbor,
	establishVaultClientSession, establishVaultServerSession, evaluateShare, hybridSign, randomBytes, respondVaultServerHello,
	sameCbor, toBase64Url,
} from '@trekker-camp/heartlink-crypto';
import { emptyHead, id, newTicketClaims, nodes, reply, signVaultTicket } from '../built/index.js';
import { advanceClock, decode, setup } from './fixtures.mjs';

async function attempt(f, meta, node, request = id(), point = blindPin('999999').blindedElement) {
	const channel = await f.client.channel(node, 'eval');
	return { channel, reply: await channel.call('eval', [meta.binding[3], request, point, hashStructure(meta.binding)]), request };
}

async function output(f, pin) {
	const b = blindPin(pin);
	const shares = [];
	for (const node of ['cf', 'vercel']) {
		const [, secret, commitment] = await f.state(node);
		const index = nodes.indexOf(node) + 1;
		const context = [index];
		shares.push({ index, commitment, context, ...evaluateShare(f.origin, secret, commitment, b.blindedElement, context) });
	}
	return combineAndUnblind(f.origin, b.blindFactor, shares, b.blindedElement);
}

test('three adapters activate one generation, every pair recovers, and opaque proxy traffic contains no secrets', async t => {
	const f = await setup(t);
	f.capture = [];
	const meta = await f.client.registerPin(f.opts);
	const secrets = [Buffer.from(f.opts.pin), f.opts.bk, await output(f, f.opts.pin)];
	for (const node of nodes) {
		const state = await f.state(node);
		secrets.push(state[1]);
		assert.deepEqual(state[0], meta.binding);
	}
	for (const order of [['cf', 'vercel'], ['vps', 'cf'], ['vps', 'vercel']]) {
		const start = f.capture.length;
		assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, order), f.opts.bk);
		assert.deepEqual(f.capture.slice(start).filter(r => r.action === 'confirm').map(r => r.node).sort(), [...order].sort());
	}
	for (const record of f.capture) {
		const headers = Buffer.from(JSON.stringify([record.url, record.headers]));
		for (const bytes of secrets) for (const data of [headers, record.request, record.response]) {
			assert.equal(data.includes(bytes), false);
			assert.equal(data.includes(toBase64Url(bytes)), false);
		}
	}
	for (const node of nodes) assert.equal((await f.state(node))[5], 7);
	assert.equal((await fetch(f.upstream.vps + '/healthz')).status, 200);
	await f.wipe();
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, ['vps', 'cf']), f.opts.bk);
});

test('client discards a node with authenticated transport and an invalid DLEQ answer', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const handshakes = new Map();
	const queried = [];
	f.intercept = async (node, action, req, invoke) => {
		if (action === 'eval') queried.push(node);
		if (node !== 'cf') return invoke();
		const body = decode(await req.arrayBuffer());
		if (action === 'hello') {
			const hello = respondVaultServerHello(f.origin, body[2], node, f.roots.cf.secretKey, Date.now() + 60000);
			handshakes.set(toBase64Url(hello.hello[0][4]), hello.privateState);
			return reply(hello.hello);
		}
		assert.equal(action, 'eval');
		const session = establishVaultServerSession(f.origin, handshakes.get(toBase64Url(body[0])), body[1]);
		const [gen, reqId, point] = decodeCbor(await session.decrypt('eval', body[2]));
		const [, key, commitment] = await f.state(node);
		const proof = evaluateShare(f.origin, key, commitment, point, [f.origin, f.userId, gen, 2, reqId, point]);
		const result = await session.encrypt('eval', encodeCbor([point, proof.dleqProof, randomBytes(32)]));
		session.close();
		return reply(result);
	};
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, ['vps', 'cf']), f.opts.bk);
	assert.deepEqual(queried.sort(), [...nodes].sort());
});

test('twenty competing evaluations debit once, idempotent replay is exact, final valid confirm resets the budget', async t => {
	const jump = advanceClock(t);
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const y = await output(f, f.opts.pin);
	for (const node of nodes) {
		const b = blindPin(f.opts.pin);
		const trials = await Promise.all(Array.from({ length: 20 }, () => attempt(f, meta, node, id(), b.blindedElement)));
		const good = trials.filter(r => r.reply);
		assert.equal(good.length, 1);
		assert.equal((await f.state(node))[5], 6);
		const replay = await attempt(f, meta, node, good[0].request, b.blindedElement);
		assert.deepEqual(replay.reply, good[0].reply);
		await assert.rejects(attempt(f, meta, node, good[0].request));
		assert.equal((await f.state(node))[5], 6);
		for (const trial of trials) trial.channel.close();
		replay.channel.close();
		for (let spent = 2; spent <= 7; spent++) {
			jump(125000);
			const a = await attempt(f, meta, node, id(), b.blindedElement);
			assert.ok(a.reply);
			if (spent === 7) {
				assert.equal((await f.state(node))[5], 0);
				const key = await deriveVaultResetAuthKey(y, f.origin, f.userId, meta.binding[3], node);
				const mac = computeVaultConfirmMac(key, f.origin, [f.userId, meta.binding[3], node, a.request, a.reply[2]]);
				assert.equal(await a.channel.call('confirm', [key, mac]), true);
				assert.equal((await f.state(node))[5], 7);
			}
			a.channel.close();
		}
	}
});

test('rotating pairs exhaust at ten guesses, failed last confirm and expired last challenge permanently lock', async t => {
	const jump = advanceClock(t);
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const pairs = [['vps', 'cf'], ['cf', 'vercel'], ['vps', 'vercel']];
	let guesses = 0;
	for (let round = 0; round < 12; round++) {
		const point = blindPin('999999').blindedElement;
		const results = await Promise.all(pairs[round % 3].map(n => attempt(f, meta, n, id(), point)));
		if (results.every(r => r.reply)) guesses++;
		if (round === 9) {
			const a = results[0];
			assert.equal(await a.channel.call('confirm', [randomBytes(32), randomBytes(32)]), false);
			assert.equal((await f.state('vps'))[7], true);
		}
		results.forEach(r => r.channel.close());
		jump(125000);
	}
	assert.equal(guesses, 10);
	for (const node of nodes) {
		const r = await attempt(f, meta, node);
		assert.equal(r.reply, null);
		assert.deepEqual((await f.state(node)).slice(5, 6), [0]);
		assert.equal((await f.state(node))[7], true);
		r.channel.close();
	}
});

test('client recoverWithPin allows 9 wrong guesses, locks on 10th with PIN_LOCKED, and rejects correct PIN afterwards', async t => {
	const jump = advanceClock(t);
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	for (let i = 1; i <= 9; i++) {
		await assert.rejects(() => f.client.recoverWithPin('000000', meta), err => err.message !== 'PIN_LOCKED' && err.message !== 'PIN_UNAVAILABLE');
		jump(70000);
	}
	await assert.rejects(() => f.client.recoverWithPin('000000', meta), /PIN_LOCKED/);
	jump(4000000);
	await assert.rejects(() => f.client.recoverWithPin(f.opts.pin, meta), /PIN_LOCKED/);
});

test('ticket claims, routing, handshake state, ciphertext, and record sequence are bound', async t => {
	const jump = advanceClock(t);
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const node = 'cf';
	const client = createVaultClientHello(f.userId, node, f.pub.providerId, f.pub.profileId);
	const claims = newTicketClaims(f.origin, f.userId, 'eval', node);
	for (const patch of [{ origin: 'https://other.test' }, { userId: 'elsewhere' }, { nodeId: 'vps' }, { op: 'register' }, { issuedAt: 0, expiresAt: 1 }]) {
		const bad = signVaultTicket({ ...claims, ...patch }, f.site.secretKey);
		assert.equal((await f.wire(node, 'hello', ['eval', bad, client])).status, 400);
	}
	const helloPayload = ['eval', signVaultTicket(claims, f.site.secretKey), client];
	const hello = decode(await (await f.wire(node, 'hello', helloPayload)).arrayBuffer());
	assert.equal((await f.wire(node, 'hello', helloPayload)).status, 400);
	const { session, ciphertext } = establishVaultClientSession(f.origin, client, hello, f.nodeKeys.cf);
	const record = await session.encrypt('eval', encodeCbor([1, id(), blindPin(f.opts.pin).blindedElement, hashStructure(meta.binding)]));
	const payload = [hello[0][4], ciphertext, record];
	const corrupted = structuredClone(payload);
	corrupted[2][1][2][0] ^= 1;
	assert.equal((await f.wire(node, 'eval', corrupted)).status, 400);
	assert.equal((await f.wire(node, 'eval', payload, 'other')).status, 400);
	assert.equal((await f.wire('vercel', 'eval', payload)).status, 400);
	assert.equal((await f.wire(node, 'eval', payload)).status, 200);
	assert.equal((await f.wire(node, 'eval', payload)).status, 400);
	assert.equal((await f.wire(node, 'confirm', [hello[0][4], null, record])).status, 400);
	jump(61000);
	assert.equal((await f.wire(node, 'confirm', [hello[0][4], null, [1, record[1]]])).status, 400);
	assert.equal((await f.state(node))[5], 6);
	session.close();
});

test('CAS rotation chooses one winner, preserves prepare and activate receipts, and recovers a lost reply', async t => {
	const f = await setup(t);
	const first = await f.client.registerPin(f.opts);
	const pending = [];
	const options = pin => ({ ...f.opts, pin, savePending: async plan => { pending.push(plan); } });
	const outcomes = await Promise.allSettled([f.client.rotatePin(1, options('000112')), f.client.rotatePin(1, options('001122'))]);
	assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
	const winnerIndex = outcomes.findIndex(o => o.status === 'fulfilled');
	const meta = outcomes[winnerIndex].value;
	const plan = pending.find(p => sameCbor(p.registration.binding, meta.binding));
	assert.deepEqual(await f.client.resumePinChange(f.opts.bk, plan), meta);
	for (const node of nodes) {
		const receipt = await f.client.call(node, 'status', [meta.binding[1]]);
		assert.deepEqual(receipt[0], [meta.binding, node, 'active']);
		assert.equal((await f.state(node))[5], 7);
	}
	await assert.rejects(f.client.recoverWithPin(f.opts.pin, first));
	const pin = ['000112', '001122'][winnerIndex];
	assert.deepEqual(await f.client.recoverWithPin(pin, meta), f.opts.bk);
	let saved;
	f.after = async (node, action, response) => {
		if (node === 'cf' && action === 'activate' && response.ok && (await f.state('cf'))[0][3] === 3) throw new Error('Lost response');
	};
	await assert.rejects(f.client.rotatePin(2, { ...f.opts, savePending: async plan3 => { saved = plan3; } }));
	f.after = null;
	assert.deepEqual((await f.client.call('cf', 'status', [saved.registration.binding[1]]))[0], [saved.registration.binding, 'cf', 'active']);
	await f.client.resumePinChange(f.opts.bk, saved);
	const binding = [...saved.registration.binding];
	binding[1] = id();
	const destroy = [binding, 'active'];
	const auth = ['owner', hybridSign(f.origin, 'vault-destroy', destroy, f.opts.management.secret)];
	assert.deepEqual((await f.client.call('cf', 'destroy', [...destroy, auth]))[0], [destroy, 'cf', 'destroyed']);
	assert.equal(await f.state('cf'), null);
});

test('manifest validates full-device authority, signed challenge, CAS, receipts and quorum', async t => {
	const f = await setup(t);
	const signer = { keyId: 'device', secret: f.dk.secretKey };
	const old = await f.client.readVerifiedManifestHead();
	assert.deepEqual(old, { head: emptyHead, initialized: false });
	const body = [f.userId, 1, 1, emptyHead[2], randomBytes(32)];
	await assert.rejects(f.client.publishManifestHead(emptyHead, body, f.opts.management));
	const op = id();
	const next = await f.client.publishManifestHead(emptyHead, body, signer, op);
	assert.deepEqual(await f.client.publishManifestHead(emptyHead, body, signer, op), next);
	assert.deepEqual((await f.client.readVerifiedManifestHead()).head, next);
	await assert.rejects(f.client.publishManifestHead(emptyHead, body, signer));
	const realCall = f.client.call.bind(f.client);
	t.mock.method(f.client, 'call', async (node, action, input) => {
		const result = await realCall(node, action, input);
		if (node !== 'vps' && input[0] === 'read') {
			const forged = [...result[0]];
			forged[1] = randomBytes(32);
			return [forged, hybridSign(f.origin, 'vault-manifest-read', forged, f.roots[node].secretKey)];
		}
		return result;
	});
	await assert.rejects(f.client.readVerifiedManifestHead());
});

test('VPS restart retains the pending session, debit and challenge, and a valid reset key still requires the correct MAC', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const key = await deriveVaultResetAuthKey(await output(f, f.opts.pin), f.origin, f.userId, 1, 'vps');
	const channel = await f.client.channel('vps', 'eval');
	const request = [1, id(), blindPin(f.opts.pin).blindedElement, hashStructure(meta.binding)];
	assert.ok(await channel.call('eval', request));
	await f.restartVps();
	assert.equal((await f.state('vps'))[5], 6);
	assert.equal(await f.client.call('vps', 'eval', [1, id(), request[2], request[3]]), null);
	assert.equal(await channel.call('confirm', [key, randomBytes(32)]), false);
	channel.close();
	const slot = await f.state('vps');
	assert.equal(slot[8], null);
	assert.equal(slot[5], 6);
	assert.ok(slot[6] > Date.now());
});
