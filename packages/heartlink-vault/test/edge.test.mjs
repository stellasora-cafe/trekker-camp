/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createVaultClientHello, encodeCbor, generateHybridSignKeyPair, hybridSign, randomBytes, sameCbor, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { setup, PgPool } from './fixtures.mjs';
import { createVaultBlindProxyHandler, prefix, newTicketClaims, signVaultTicket, verifyVaultTicket, PostgresStore } from '../built/index.js';
import { readConfig } from '../built/entries/config.js';

for (const entry of ['cf-worker', 'vercel-handler']) {
	test(entry + ' bundles for web runtimes without Node builtins or external imports', async () => {
		const result = await build({
			entryPoints: ['src/entries/' + entry + '.ts'], bundle: true, platform: 'browser', format: 'esm',
			conditions: ['worker', 'browser'], write: false, metafile: true, target: 'es2022',
		});
		const output = Object.values(result.metafile.outputs);
		assert.equal(output.length, 1);
		assert.deepEqual(output[0].imports, []);
		assert.doesNotMatch(result.outputFiles[0].text, /(?:from\s*|import\s*\(|require\s*\()\s*["']node:/);
	});
}

test('blind proxy validates routes, suppresses redirects and strips credentials and connection headers', async () => {
	const origin = 'https://main.test';
	const targets = { vps: 'http://vps.internal', cf: 'https://worker.test', vercel: 'https://function.test' };
	let count = 0;
	const proxy = createVaultBlindProxyHandler(targets, async req => {
		count++;
		assert.equal(req.url, targets.cf + prefix + 'cf/status');
		assert.equal(req.redirect, 'manual');
		assert.deepEqual([...req.headers.keys()], ['content-type']);
		assert.deepEqual([...new Uint8Array(await req.arrayBuffer())], [9, 2, 8]);
		return new Response(Uint8Array.of(1, 2, 3), { headers: { 'content-type': 'application/cbor', 'set-cookie': 'bad', 'connection': 'close' } });
	});
	for (const path of ['cf/status/extra', 'bogus/eval', 'cf/%73tatus', 'vps/witness/freshness', 'cf/status?target=abc']) {
		assert.equal((await proxy(new Request(origin + prefix + path, { method: 'POST' }))).status, 404);
	}
	assert.equal(count, 0);
	const req = new Request(origin + prefix + 'cf/status', {
		method: 'POST', body: Uint8Array.of(9, 2, 8),
		headers: { 'content-type': 'application/cbor', cookie: 'private', authorization: 'private', connection: 'x-heartlink-user', 'x-heartlink-user': 'test' },
	});
	const result = await proxy(req);
	assert.deepEqual([...result.headers.keys()], ['content-type']);
	assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [1, 2, 3]);
	const redirect = createVaultBlindProxyHandler(targets, async () => Response.redirect('https://third.test'));
	assert.equal((await redirect(new Request(origin + prefix + 'cf/hello', { method: 'POST' }))).status, 502);
});

test('blind proxy caps streamed bytes before the first upstream call', async () => {
	const proxy = createVaultBlindProxyHandler({ cf: 'https://worker.test' }, () => assert.fail('unexpected upstream call'));
	let pulls = 0;
	const body = new ReadableStream({ pull(controller) {
		controller.enqueue(new Uint8Array(++pulls === 1 ? 1024 * 1024 : 1));
	} });
	const request = new Request('https://main.test' + prefix + 'cf/status', { body, method: 'POST', duplex: 'half' });
	assert.equal((await proxy(request)).status, 413);
});

test('CF authenticates hello before namespace lookup and only a durable session starts an alarm', async t => {
	const f = await setup(t);
	const hello = createVaultClientHello(f.userId, 'cf', f.pub.providerId, f.pub.profileId);
	const claims = newTicketClaims(f.origin, f.userId, 'eval', 'cf');
	assert.throws(() => signVaultTicket({ ...claims, nodeId: null }, f.site.secretKey));
	const valid = signVaultTicket(claims, f.site.secretKey);
	const missingNode = [...valid[0]];
	missingNode[3] = null;
	const malformed = structuredClone(valid);
	malformed[1][0][0] ^= 1;
	for (const ticket of [null, malformed, [missingNode, hybridSign(f.origin, 'vault-ticket', missingNode, f.site.secretKey)],
		...['vps', 'vercel'].map(nodeId => signVaultTicket({ ...claims, nodeId }, f.site.secretKey)),
		signVaultTicket({ ...claims, expiresAt: Date.now() - 1 }, f.site.secretKey)]) {
		assert.equal((await f.wire('cf', 'hello', ['eval', ticket, hello])).status, 400);
	}
	assert.equal(f.cf.VAULT_USERS.lookups, 0);
	assert.equal((await f.wire('cf', 'eval', [new Uint8Array(16), null, []])).status, 400);
	const instance = f.cf.VAULT_USERS.instance(f.userId);
	assert.deepEqual(instance.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), []);
	assert.equal(await instance.storage.getAlarm(), null);
	assert.equal((await f.wire('cf', 'hello', ['eval', valid, hello])).status, 200);
	assert.ok(await instance.storage.getAlarm());
	const skewed = signVaultTicket(newTicketClaims(f.origin, f.userId, 'eval', 'cf', Date.now() + 5000), f.site.secretKey);
	assert.equal((await f.wire('cf', 'hello', ['eval', skewed, hello])).status, 200);
	const tooFarAhead = signVaultTicket(newTicketClaims(f.origin, f.userId, 'eval', 'cf', Date.now() + 15000), f.site.secretKey);
	assert.equal((await f.wire('cf', 'hello', ['eval', tooFarAhead, hello])).status, 400);
});

test('Postgres expiry cleanup stays under the account lock and consumption checks the deadline after reading jti', async t => {
	const pool = new PgPool();
	const f = await setup(t, pool);
	const store = new PostgresStore(pool);
	for (const user of ['a', 'b']) await store.withUserTransaction(user, async tx => tx.put('ticket', 'old', 1, 1));
	await store.withUserTransaction('b', async () => {});
	assert.deepEqual([...pool.values.values()].map(v => v.scope), ['user/a']);
	const claims = newTicketClaims(f.origin, 'a', 'eval', 'vercel', 1000);
	const ticket = signVaultTicket(claims, f.site.secretKey);
	let now = claims.expiresAt - 1;
	await assert.rejects(store.withUserTransaction('a', tx => verifyVaultTicket(ticket, claims, f.site.publicKey, {
		get: async (...args) => { const result = await tx.get(...args); now++; return result; },
		put: () => assert.fail('expired ticket consumed'),
	}, () => now)));
	const live = newTicketClaims(f.origin, 'a', 'eval', 'vercel');
	const signed = signVaultTicket(live, f.site.secretKey);
	const consume = () => store.withUserTransaction('a', tx => verifyVaultTicket(signed, live, f.site.publicKey, tx));
	const results = await Promise.allSettled([consume(), consume()]);
	assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
});

test('readConfig resolves dynamic directory-signed authorized keys and rejects tampered or expired responses', async () => {
	const pack = value => toBase64Url(encodeCbor(value));
	const makeSeeds = () => {
		const pair = [randomBytes(32), randomBytes(32)];
		return { seeds: pack(pair), kp: generateHybridSignKeyPair(...pair) };
	};
	const origin = 'https://camp.test';
	const ticket = makeSeeds();
	const dir = makeSeeds();
	const vps = makeSeeds();
	const cf = makeSeeds();
	const vercel = makeSeeds();
	const userKey = makeSeeds().kp.publicKey;
	const env = {
		VAULT_NODE_SEEDS: vps.seeds,
		VAULT_CONFIG: JSON.stringify({
			origin,
			directoryOrigin: 'http://web.internal:3000',
			providerId: 'camp-v1',
			profileId: 'heartlink-2of3-v1',
			ticketKey: pack(ticket.kp.publicKey),
			directoryKey: pack(dir.kp.publicKey),
			nodeKeys: { vps: pack(vps.kp.publicKey), cf: pack(cf.kp.publicKey), vercel: pack(vercel.kp.publicKey) },
			authorizedKeys: {},
		}),
	};
	const now = Date.now();
	const validBody = ['user-1', 'management', 'user-1', userKey, now, now + 60000];
	const validSig = hybridSign(origin, 'vault-authorized-key', validBody, dir.kp.secretKey);
	const { vault } = readConfig(env, 'vps', async (input, init) => {
		assert.equal(String(input), 'http://web.internal:3000/heartlink-vault/v1/directory-key/user-1/management/user-1');
		assert.equal(init?.redirect, 'manual');
		return new Response(encodeCbor([validBody, validSig]), { status: 200, headers: { 'content-type': 'application/cbor' } });
	});
	const resolved = await vault.authorizedKey('user-1', 'management', 'user-1');
	assert.ok(resolved && sameCbor(resolved, userKey));

	const { vault: redirectVault } = readConfig(env, 'vps', async () => new Response(null, { status: 302, headers: { location: 'https://other.test' } }));
	assert.equal(await redirectVault.authorizedKey('user-1', 'management', 'user-1'), null);

	const witnessSeeds = makeSeeds();
	const witnessEnv = {
		VAULT_NODE_SEEDS: cf.seeds,
		VAULT_WITNESS_SEEDS: witnessSeeds.seeds,
		VAULT_CONFIG: JSON.stringify({
			...JSON.parse(env.VAULT_CONFIG),
			logId: 'heartlink-directory-v1',
			directoryKeyId: 'dir-key-1',
			setId: 'camp-witness-v1',
		}),
	};
	const { witness } = readConfig(witnessEnv, 'cf');
	assert.ok(witness?.resetAuthority && sameCbor(witness.resetAuthority, dir.kp.publicKey));

	const expiredBody = ['user-1', 'management', 'user-1', userKey, now - 70000, now - 1000];
	const expiredSig = hybridSign(origin, 'vault-authorized-key', expiredBody, dir.kp.secretKey);
	const { vault: expiredVault } = readConfig(env, 'vps', async () => new Response(encodeCbor([expiredBody, expiredSig]), { status: 200 }));
	assert.equal(await expiredVault.authorizedKey('user-1', 'management', 'user-1'), null);

	const badSig = structuredClone(validSig);
	badSig[0][0] ^= 1;
	const { vault: tamperedVault } = readConfig(env, 'vps', async () => new Response(encodeCbor([validBody, badSig]), { status: 200 }));
	assert.equal(await tamperedVault.authorizedKey('user-1', 'management', 'user-1'), null);
});
