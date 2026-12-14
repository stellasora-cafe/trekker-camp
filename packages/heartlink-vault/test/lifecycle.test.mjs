/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blindPin, hashStructure, decodeCbor, encodeCbor, hybridSign, open, randomBytes } from '@trekker-camp/heartlink-crypto';
import { emptyHead, id, nodes, ThresholdVaultClient } from '../built/index.js';
import { advanceClock, setup } from './fixtures.mjs';

test('preopens only one-use sessions and relays sealed initial writes after the local journal', async t => {
	const f = await setup(t);
	const relay = new ThresholdVaultClient(f.client.config);
	const writes = [];
	f.intercept = (node, op, req, invoke) => {
		if (op !== 'hello') writes.push([node, op]);
		return invoke();
	};
	const warm = new ThresholdVaultClient(f.client.config);
	await warm.warmup('register');
	await warm.prepareRegistration(f.opts.pin);
	assert.deepEqual(writes, []);
	f.client.takeWarmup(warm);
	const meta = await f.client.registerPin(f.opts, (registration, records) => {
		assert.ok(f.journals.has(registration.binding[1]));
		assert.equal(records.length, 3);
		return relay.relayRegistration(registration.binding, records);
	});
	assert.deepEqual(writes[0], ['vps', 'register']);
	assert.equal(writes.filter(([, op]) => op === 'status').length, 0);
	assert.equal(writes.filter(([, op]) => op === 'activate').length, 6);
	writes.length = 0;
	await warm.warmup('eval');
	assert.deepEqual(writes, []);
	for (const node of nodes) assert.equal((await f.state(node))[5], 7);
	f.client.takeWarmup(warm);
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, ['cf', 'vps']), f.opts.bk);
	assert.equal(writes.filter(([, op]) => op === 'eval').length, 2);
	f.client.close();
});

test('mixed registration supports a legacy node and a relay forwarding the full wrapped reply', async t => {
	const f = await setup(t);
	const relay = new ThresholdVaultClient(f.client.config);
	const reads = [];
	let forwarded;
	f.intercept = async (node, op, req, invoke) => {
		const res = await invoke();
		if (op === 'status') reads.push(node);
		if (op !== 'register') return res;
		const reply = decodeCbor(new Uint8Array(await res.clone().arrayBuffer()));
		if (node === 'vps') forwarded = reply;
		return node === 'cf' ? new Response(encodeCbor(reply[0]), { headers: res.headers }) : res;
	};
	const meta = await f.client.registerPin(f.opts, async (r, records) => {
		const result = await relay.relayRegistration(r.binding, records);
		result[0][0] = forwarded;
		return result;
	});
	assert.deepEqual(reads, ['cf']);
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta), f.opts.bk);
});

test('a legacy node already active after a lost reply can replay the same sealed journal', async t => {
	const f = await setup(t);
	const relay = new ThresholdVaultClient(f.client.config);
	f.intercept = async (node, op, req, invoke) => {
		const res = await invoke();
		if (node !== 'cf' || (op !== 'register' && op !== 'replace')) return res;
		const reply = decodeCbor(new Uint8Array(await res.clone().arrayBuffer()));
		return Array.isArray(reply[0]) ? new Response(encodeCbor(reply[0]), { headers: res.headers }) : res;
	};
	for (const generation of [1, 2]) {
		const input = { ...f.opts, pin: '34129' + generation, rootBlobHash: randomBytes(48) };
		const send = (registration, records) => relay.relayRegistration(registration.binding, records);
		const start = generation === 1 ? f.client.registerPin.bind(f.client) : f.client.rotatePin.bind(f.client, 1);
		await assert.rejects(start(input, async (...args) => {
			assert.ok(await send(...args));
			throw new Error('lost reply');
		}), /lost reply/);
		const journal = [...f.journals.values()].at(-1);
		const restored = await f.client.resumePinChange(input.bk, journal, send);
		assert.equal(restored.binding[3], generation);
		assert.deepEqual(await f.client.recoverWithPin(input.pin, restored), input.bk);
	}
});

test('a stalled evaluation uses the spare without spending a second timeout retrying the same node', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const client = new ThresholdVaultClient({ ...f.client.config, timeoutMs: 500 });
	await client.warmup('eval');
	const attempted = [];
	f.intercept = (node, op, req, invoke) => {
		if (op !== 'eval') return invoke();
		attempted.push(node);
		if (node !== 'vps') return invoke();
		return new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }));
	};
	assert.deepEqual(await client.recoverWithPin(f.opts.pin, meta, nodes), f.opts.bk);
	assert.deepEqual(attempted.sort(), [...nodes].sort());
	client.close();
});

test('a stalled hello ticket leaves the two responsive nodes available for recovery', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const client = new ThresholdVaultClient({ ...f.client.config, timeoutMs: 750,
		ticket: (node, op) => node === 'cf' ? new Promise(() => {}) : f.ticket(node, op),
	});
	const [status] = await Promise.all([client.activeSlot(true), client.warmup('eval'), client.readVerifiedManifestHead()]);
	assert.equal(status.complete, false);
	assert.deepEqual(status.binding, meta.binding.slice(3));
	assert.deepEqual(await client.recoverWithPin(f.opts.pin, meta, status.order), f.opts.bk);
	client.close();
});

test('a changed PIN discards local preparation and no attempt is charged before a real guess', async t => {
	const f = await setup(t);
	const changed = '100001';
	const requests = [];
	f.intercept = (node, op, req, invoke) => {
		requests.push(op);
		return invoke();
	};
	await f.client.prepareRegistration(f.opts.pin);
	assert.deepEqual(requests, []);
	assert.equal(f.journals.size, 0);
	const meta = await f.client.registerPin({ ...f.opts, pin: changed });
	const { order } = await f.client.activeSlot(true);
	const calls = [];
	f.intercept = (node, op, req, invoke) => {
		if (op !== 'hello') calls.push(op);
		return invoke();
	};
	let used = false;
	await assert.rejects(f.client.withRecoveredKey(f.opts.pin, meta, order, async () => { used = true; }), /PIN_WRONG:9$/);
	assert.equal(used, false);
	assert.deepEqual(calls, ['eval', 'eval', 'confirm', 'confirm']);
	const retry = await f.client.activeSlot(true);
	const cancel = new AbortController();
	const waiting = f.client.waitForRetry(cancel.signal);
	cancel.abort();
	await assert.rejects(waiting, { name: 'AbortError' });
	await assert.rejects(f.client.recoverWithPin(changed, meta, retry.order), /PIN_COOLDOWN/);
	assert.equal(calls.filter(op => op === 'eval').length, 2);
	const spare = nodes.find(node => !order.slice(0, 2).includes(node));
	assert.equal((await f.state(spare))[5], 7);
	const step = advanceClock(t);
	step(1500);
	assert.deepEqual(await f.client.recoverWithPin(changed, meta), f.opts.bk);
});

test('rotation preopens only handshakes, binds the generation and never sends a replacement before saving', async t => {
	const f = await setup(t);
	const previous = await f.client.registerPin(f.opts);
	const input = { ...f.opts, pin: '673821' };
	const warm = new ThresholdVaultClient(f.client.config);
	const operations = [];
	f.intercept = (node, op, req, invoke) => {
		if (op === 'replace') assert.equal(f.journals.size, 2);
		operations.push(op);
		return invoke();
	};
	await warm.warmup('replace');
	await warm.prepareRegistration(input.pin, 2);
	assert.equal(operations.filter(op => op !== 'hello').length, 0);
	assert.equal(f.journals.size, 1);
	for (const node of nodes) assert.deepEqual((await f.state(node))[0], previous.binding);
	f.client.takeWarmup(warm);
	operations.length = 0;
	const relay = new ThresholdVaultClient(f.client.config);
	const next = await f.client.rotatePin(1, input, (r, records) => relay.relayRegistration(r.binding, records));
	// Only the two activation phases need new channels. The browser has
	// already bound a one-use channel to each replacement.
	assert.equal(operations.filter(op => op === 'hello').length, 6);
	assert.equal(operations.filter(op => op === 'replace').length, 3);
	assert.equal(operations.filter(op => op === 'activate').length, 6);
	assert.deepEqual(await f.client.recoverWithPin(input.pin, next), input.bk);
});

test('a relayed hello saves a round trip and the client still verifies the node and nonce', async t => {
	const f = await setup(t);
	let tamper = false;
	const client = new ThresholdVaultClient({
		...f.client.config,
		transport: req => {
			assert.ok(!req.url.endsWith('/hello'));
			return f.proxy(req);
		},
		ticket: async (node, op, clientHello) => {
			const receipt = await f.proxy(new Request(f.origin + '/heartlink-vault/v1/nodes/' + node + '/hello', {
				method: 'POST', headers: { 'x-heartlink-user': f.userId, 'content-type': 'application/cbor' },
				body: encodeCbor([op, await f.ticket(node, op), clientHello]),
			}));
			const hello = decodeCbor(new Uint8Array(await receipt.arrayBuffer()));
			if (tamper) hello[0][2][0] ^= 1;
			return { hello };
		},
	});
	assert.equal((await client.activeSlot()).complete, true);
	tamper = true;
	await assert.rejects(client.activeSlot(), /PIN_UNAVAILABLE/);
});

test('a relayed reset replaces the root and authenticates all three active receipts', async t => {
	const f = await setup(t);
	const relay = new ThresholdVaultClient(f.client.config);
	const old = await f.client.registerPin(f.opts);
	const input = { ...f.opts, pin: '012014', rootBlobHash: randomBytes(48), bk: randomBytes(f.opts.bk.length) };
	const current = await f.client.activeSlot();
	assert.equal(current.complete, true);
	assert.deepEqual(current.binding, old.binding.slice(3));
	await f.client.warmup('replace');
	await f.client.prepareRegistration(input.pin, 2);
	const next = await f.client.rotatePin(1, input, (r, records) => relay.relayRegistration(r.binding, records));
	for (const node of nodes) assert.deepEqual((await f.state(node))[0], next.binding);
	assert.deepEqual(await f.client.recoverWithPin(input.pin, next), input.bk);
	assert.deepEqual((await f.client.activeSlot()).binding, next.binding.slice(3));
});

test('successful recovery waits for both confirmations and the device operation', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const work = Promise.withResolvers();
	let confirmations = 0;
	f.intercept = async (node, op, req, invoke) => {
		if (op === 'confirm') {
			await work.promise;
			confirmations++;
		}
		return invoke();
	};
	const result = await f.client.withRecoveredKey(f.opts.pin, meta, ['vps', 'cf'], async bk => {
		assert.deepEqual(bk, f.opts.bk);
		assert.equal(confirmations, 0);
		work.resolve();
		return 'registered';
	});
	assert.equal(confirmations, 2);
	assert.equal(result, 'registered');
});

test('rejects a substituted activation decision and can resume a lost registration response', async t => {
	const f = await setup(t);
	const relay = new ThresholdVaultClient(f.client.config);
	await assert.rejects(f.client.registerPin(f.opts, async (registration, records) => {
		const result = await relay.relayRegistration(registration.binding, records);
		result[1][2] = result[1][1];
		return result;
	}));
	const [journal] = f.journals.values();
	const meta = await f.client.resumePinChange(f.opts.bk, journal);
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta), f.opts.bk);
});

test('a failed relay leaves the slot pending and retry completes the original operation', async t => {
	const f = await setup(t);
	const relay = new ThresholdVaultClient(f.client.config);
	f.intercept = (node, op, req, invoke) => node === 'vercel' && op === 'register' ? new Response(null, { status: 503 }) : invoke();
	await assert.rejects(f.client.registerPin(f.opts, (r, records) => relay.relayRegistration(r.binding, records)));
	for (const node of nodes) assert.equal(await f.state(node), null);
	f.intercept = null;
	const [journal] = f.journals.values();
	await f.client.resumePinChange(f.opts.bk, journal);
	for (const node of nodes) assert.deepEqual((await f.state(node))[0], journal.registration.binding);
});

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
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, ['vps', 'cf']), f.opts.bk);
	for (const node of ['vps', 'cf']) assert.equal((await f.state(node))[5], 7);
});

test('a failed status check does not delay evaluation or charge a third node', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const charged = [];
	f.intercept = (node, action, req, invoke) => {
		if (action === 'status' && node === 'vps') return new Response(null, { status: 503 });
		if (action === 'eval') charged.push(node);
		return invoke();
	};
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta), f.opts.bk);
	assert.deepEqual(charged.sort(), ['cf', 'vercel']);
});

test('a recovery reads one status per node and falls back only for a legacy node', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const original = f.client.call.bind(f.client);
	const requests = [];
	t.mock.method(f.client, 'call', async (node, action, input) => {
		const result = await original(node, action, input);
		requests.push([node, action, input[0]]);
		return node === 'cf' && input[0] === 'attest-active' ? result.slice(0, 2) : result;
	});
	const { binding, order } = await f.client.activeSlot(true);
	assert.deepEqual(binding, meta.binding.slice(3));
	assert.deepEqual(requests.filter(r => r[2] === 'eval-state'), [['cf', 'status', 'eval-state']]);
	assert.equal(requests.length, 4);
	for (const node of nodes) assert.equal((await f.state(node))[5], 7);
	assert.deepEqual(await f.client.recoverWithPin(f.opts.pin, meta, order), f.opts.bk);
});

test('simultaneous device recovery reuses a refused evaluation after the first device confirms', async t => {
	const f = await setup(t);
	const meta = await f.client.registerPin(f.opts);
	const confirming = Promise.withResolvers();
	const released = Promise.withResolvers();
	const charged = [];
	f.intercept = async (node, action, req, invoke) => {
		if (action === 'confirm') {
			confirming.resolve();
			await released.promise;
		}
		const result = await invoke();
		if (action === 'eval') {
			charged.push(node);
			if (charged.length === 4) released.resolve();
		}
		return result;
	};
	const recover = () => f.client.recoverWithPin(f.opts.pin, meta, ['cf', 'vps']);
	const first = recover();
	await confirming.promise;
	const recovered = await Promise.all([first, recover()]);
	for (const key of recovered) assert.deepEqual(key, f.opts.bk);
	assert.equal(charged.length, 6);
	for (const node of nodes) {
		const state = await f.state(node);
		assert.equal(state[5], 7);
		assert.equal(state[8], null);
	}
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
	f.intercept = (node, action, req, invoke) => action === 'activate' ? new Response(null, { status: 503 }) : invoke();
	const mock = t.mock.method(f.client, 'call', async (node, action, payload) => {
		const result = await call(node, action, payload);
		if (action === 'register') {
			preparations.set(node, payload);
			receipts.set(node, result);
		}
		return result;
	});
	await assert.rejects(f.client.registerPin(f.opts));
	f.intercept = null;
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
	const before = await f.client.activeSlot();
	assert.equal(before.complete, false);
	assert.deepEqual(before.binding, old.binding.slice(3));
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
		return call(node, action, payload);
	});
	f.intercept = (node, action, req, invoke) => action === 'activate' && node === 'vercel' ? new Response(null, { status: 503 }) : invoke();
	const opts = { ...f.opts, pin: '431200' };
	await assert.rejects(f.client.rotatePin(before.binding[0], opts));
	f.intercept = null;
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
