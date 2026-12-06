/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blindPin, hashStructure, decodeCbor, hybridSign, open, randomBytes } from '@trekker-camp/heartlink-crypto';
import { emptyHead, id, nodes } from '../built/index.js';
import { advanceClock, setup } from './fixtures.mjs';

test('pending slots cannot evaluate, same-base registration cannot overwrite, substituted reset digest fails authorization', async t => {
	const f = await setup(t);
	let plan;
	f.intercept = (node, action, _req, invoke) => node === 'vercel' && action === 'register' ? new Response(null, { status: 503 }) : invoke();
	await assert.rejects(f.client.registerPin({ ...f.opts, savePending: async pending => { plan = pending; } }));
	const meta = plan.registration;
	const { binding } = meta;
	assert.equal((await f.client.call('cf', 'status', [binding[1]]))[0][2], 'prepared');
	await assert.rejects(f.client.call('cf', 'eval', [1, id(), blindPin(f.opts.pin).blindedElement, hashStructure(binding)]));
	f.intercept = null;
	const clear = await open(f.opts.bk, f.origin, ['vault-local-prepare', binding], plan.localJournal);
	const [share, , auth] = decodeCbor(clear)[2];
	const body = [f.userId, meta.slotId, 1, f.pub.providerId, f.pub.profileId, meta.commitments, meta.wrappedBK];
	await assert.rejects(f.client.call('vercel', 'register', [binding, share, meta.commitments, randomBytes(48), body, auth]));
	await f.client.resumePinChange(f.opts.bk, plan);
	const altered = structuredClone(meta);
	altered.binding[5] = randomBytes(48);
	await assert.rejects(f.client.recoverWithPin(f.opts.pin, altered));
	assert.equal((await f.state('cf'))[5], 7);
	await assert.rejects(f.client.registerPin(f.opts));
	assert.deepEqual((await f.state('cf'))[0], binding);
});

test('per-node throttling falls back to the third node and backoff doubles on successive failures', async t => {
	const jump = advanceClock(t);
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const evaluate = () => f.client.call('cf', 'eval', [1, id(), blindPin('999999').blindedElement, hashStructure(meta.binding)]);
	assert.ok(await evaluate());
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, ['cf', 'vps']), f.opts.bk);
	assert.equal((await f.state('cf'))[5], 6);
	const expiry = (await f.state('cf'))[8][2];
	jump(expiry - Date.now() + 10);
	assert.equal(await evaluate(), null);
	assert.equal((await f.state('cf'))[6], expiry + 1000);
	jump(1100);
	assert.ok(await evaluate());
	const second = (await f.state('cf'))[8][2];
	jump(second - Date.now() + 10);
	assert.equal(await evaluate(), null);
	assert.equal((await f.state('cf'))[6], second + 2000);
});

test('lost confirm acknowledgement still releases an authenticated BK and both participating nodes settle', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	f.after = (node, action) => {
		if (node === 'vps' && action === 'confirm') throw new Error('lost acknowledgement');
	};
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta), f.opts.bk);
	for (const node of ['vps', 'cf']) assert.equal((await f.state(node))[5], 7);
});

test('concurrent registration journals precede reservation and exactly one binding activates on all three nodes', async t => {
	const f = await setup(t);
	const order = [];
	const call = f.client.call.bind(f.client);
	t.mock.method(f.client, 'call', (node, action, payload) => {
		if (action === 'register') {
			const op = payload[0][1];
			assert.ok(f.journals.has(op));
			order.push([op, node]);
		}
		return call(node, action, payload);
	});
	const results = await Promise.allSettled([f.client.registerPin(f.opts), f.client.registerPin(f.opts)]);
	const winners = results.filter(r => r.status === 'fulfilled');
	assert.equal(winners.length, 1);
	assert.equal(f.journals.size, 2);
	for (const op of f.journals.keys()) assert.equal(order.find(([id]) => id === op)[1], 'vps');
	for (const node of nodes) assert.deepEqual((await f.state(node))[0], winners[0].value.binding);
});

test('destroying a preparation records a terminal receipt and prevents both replay and activation', async t => {
	const f = await setup(t);
	const call = f.client.call.bind(f.client);
	const preparations = new Map();
	const receipts = new Map();
	const mock = t.mock.method(f.client, 'call', async (node, action, payload) => {
		if (action === 'activate') throw new Error('pause before activation');
		const result = await call(node, action, payload);
		if (action === 'register') {
			preparations.set(node, payload);
			receipts.set(node, result);
		}
		return result;
	});
	await assert.rejects(f.client.registerPin(f.opts));
	mock.mock.restore();
	const prepare = preparations.get('cf');
	const binding = prepare[0];
	const oldReceipt = await f.store('cf').withUserTransaction(f.userId, tx => tx.get('receipt', binding[1] + '/prepare'));
	const destruction = [...binding];
	destruction[1] = id();
	const fields = [destruction, 'pending'];
	const auth = ['owner', hybridSign(f.origin, 'vault-destroy', fields, f.opts.management.secret)];
	await call('cf', 'destroy', [...fields, auth]);
	assert.equal((await call('cf', 'status', [binding[1]]))[0][2], 'destroyed');
	await assert.rejects(call('cf', 'register', prepare));
	await assert.rejects(call('cf', 'activate', [binding, nodes.map(n => receipts.get(n))]));
	assert.equal(await f.state('cf'), null);
	// A pre-upgrade cancellation could leave both cached prepare receipts.
	await f.store('cf').withUserTransaction(f.userId, async tx => {
		tx.put('receipt', binding[1] + '/prepare', oldReceipt);
		tx.put('receipt', binding[1], receipts.get('cf'));
	});
	await assert.rejects(call('cf', 'register', prepare));
});

test('rebuilt VPS rejoins through two matching live peers and a journal replay preserves old PIN debits', async t => {
	const f = await setup(t);
	const old = await f.client.registerPin(f.opts);
	await f.restartVps(true);
	assert.equal(await f.state('vps'), null);
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, old, ['cf', 'vercel']), f.opts.bk);
	for (const node of ['cf', 'vercel']) {
		await f.client.call(node, 'eval', [1, id(), blindPin(f.opts.pin).blindedElement, hashStructure(old.binding)]);
	}
	const call = f.client.call.bind(f.client);
	const mock = t.mock.method(f.client, 'call', async (node, action, payload) => {
		if (action === 'replace' && node === 'vps') {
			const evidence = payload[6];
			assert.equal(evidence.length, 2);
			const damaged = structuredClone(evidence);
			damaged[0][1][0][0] ^= 1;
			for (const bad of [[], evidence.slice(0, 1), [evidence[0], evidence[0]], damaged]) {
				await assert.rejects(call(node, action, [...payload.slice(0, 6), bad]));
			}
		}
		if (action === 'activate' && node === 'vercel') throw new Error('pause at activation barrier');
		return call(node, action, payload);
	});
	const opts = { ...f.opts, pin: '431200' };
	await assert.rejects(f.client.rotatePin(1, opts));
	mock.mock.restore();
	for (const node of ['cf', 'vercel']) {
		const active = await f.state(node);
		assert.equal(active[0][3], 1);
		assert.equal(active[5], 6);
	}
	assert.equal(await f.state('vps'), null);
	const plan = [...f.journals.values()].find(p => p.registration.binding[3] === 2);
	const next = await f.client.resumePinChange(f.opts.bk, plan);
	for (const node of nodes) assert.deepEqual((await f.state(node))[0], next.binding);
	const channel = f.client.channel.bind(f.client);
	const pair = t.mock.method(f.client, 'channel', (node, action) => {
		assert.notEqual(node, 'vercel');
		return channel(node, action);
	});
	assert.deepEqual(await f.client.recoverWithPin(opts.pin, next, ['vps', 'cf']), f.opts.bk);
	assert.equal(pair.mock.callCount(), 2);
});

test('partial manifest commits fence lagging reads, converge by opId and resist a stale signed VPS vote', async t => {
	const f = await setup(t);
	const signer = { keyId: 'device', secret: f.dk.secretKey };
	const call = f.client.call.bind(f.client);
	for (const initial of [true, false]) {
		const expected = initial ? emptyHead : (await f.client.readVerifiedManifestHead()).head;
		const body = [f.userId, 1, expected[1] + 1, expected[2], randomBytes(32)];
		const op = id();
		const interrupted = t.mock.method(f.client, 'call', (node, action, input) => {
			if (input[0] === 'publish' && (initial ? node !== 'cf' : node === 'vercel')) throw new Error('interrupted');
			if (input[0] === 'read' && node === 'cf') throw new Error('committed node unavailable');
			if (input[0] === 'read' && !initial && node === 'vps') {
				const stale = [f.userId, input[1], ...expected, true, false];
				return [stale, hybridSign(f.origin, 'vault-manifest-read', stale, f.roots.vps.secretKey)];
			}
			return call(node, action, input);
		});
		await assert.rejects(f.client.publishManifestHead(expected, body, signer, op));
		await assert.rejects(f.client.readVerifiedManifestHead());
		interrupted.mock.restore();
		await assert.rejects(f.client.readVerifiedManifestHead());
		const next = await f.client.publishManifestHead(expected, body, signer, op);
		const stale = t.mock.method(f.client, 'call', (node, action, input) => {
			if (input[0] === 'read' && node === 'vps') {
				const vote = [f.userId, input[1], ...expected, !initial, false];
				return [vote, hybridSign(f.origin, 'vault-manifest-read', vote, f.roots.vps.secretKey)];
			}
			if (node === 'cf') throw new Error('offline');
			return call(node, action, input);
		});
		await assert.rejects(f.client.readVerifiedManifestHead());
		stale.mock.restore();
		const offline = t.mock.method(f.client, 'call', (node, action, input) => {
			if (node === 'vps') throw new Error('offline');
			return call(node, action, input);
		});
		assert.deepEqual((await f.client.readVerifiedManifestHead()).head, next);
		offline.mock.restore();
		// M6: 2-of-3 quorum survives a single compromised node returning a stale non-pending head.
		const rogue = t.mock.method(f.client, 'call', (node, action, input) => {
			if (input[0] === 'read' && node === 'vps') {
				const vote = [f.userId, input[1], ...expected, !initial, false];
				return [vote, hybridSign(f.origin, 'vault-manifest-read', vote, f.roots.vps.secretKey)];
			}
			return call(node, action, input);
		});
		assert.deepEqual((await f.client.readVerifiedManifestHead()).head, next);
		rogue.mock.restore();
	}
});

test('dropped eval response retries same node idempotently without burning extra attempts', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	let dropped = false;
	f.after = (node, action) => {
		if (!dropped && node === 'vps' && action === 'eval') {
			dropped = true;
			throw new Error('proxy dropped eval response');
		}
	};
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, ['vps', 'cf']), f.opts.bk);
	assert.equal(dropped, true);
	for (const node of nodes) assert.equal((await f.state(node))[5], 7);
});

test('remaining PIN attempts bound reflects asymmetric node exhaustion accurately', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	// Mock evalStates to simulate asymmetric exhaustion: [7, 1, 0] -> only 1 pair remains, not floor(8/2)=4.
	t.mock.method(f.client, 'evalStates', async () => [
		{ node: 'vps', locked: false, remaining: 7, nextAllowedAt: 0 },
		{ node: 'cf', locked: false, remaining: 1, nextAllowedAt: 0 },
		{ node: 'vercel', locked: true, remaining: 0, nextAllowedAt: 0 },
	]);
	await assert.rejects(f.client.recoverWithPin('999999', meta, ['vps', 'cf']), /PIN_WRONG:1$/);
});
