/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	buildConsistencyProof, domainEncode, generateHybridSignKeyPair, hashStructure, hybridSign, randomBytes, sha384, smtKey, SparseMerkleTree, T, xwingKeyGenFromSeed,
} from '@trekker-camp/heartlink-crypto';
import { reply } from '../built/index.js';
import { advanceClock, setup } from './fixtures.mjs';

test('two independent witnesses replay authorized events, check consistency and renew quiet heads every five minutes', async t => {
	const jump = advanceClock(t);
	const f = await setup(t);
	const tree = new SparseMerkleTree(f.origin, 'kt-account');
	const rows = [];
	const opts = f.freshOpts();

	function append(account, signer, revision, previous) {
		const key = smtKey(f.origin, 'kt-account', account);
		const path = tree.proof(key)[3];
		const value = [revision, 1, hashStructure(signer.publicKey), 1, randomBytes(48), revision, randomBytes(32), randomBytes(32), randomBytes(32)];
		const core = [revision === 1 ? 'register' : 'update', account, 1, revision, previous, sha384(domainEncode(f.origin, 'directory-value', [value]))];
		const auth = hybridSign(f.origin, 'kt-event', [opts.logId, ...core], signer.secretKey);
		const row = [...core, hashStructure(auth)];
		rows.push(row);
		tree.set(key, value);
		return [row, value, signer.publicKey, auth, path];
	}

	function sign(sth) {
		return [sth, hybridSign(f.origin, 'kt-sth', sth, f.directory.secretKey)];
	}

	function submit(oldSize, events) {
		const sth = [opts.logId, rows.length, T(f.origin, 'kt-log', rows), tree.root, opts.keyId];
		return [sign(sth), buildConsistencyProof(f.origin, 'kt-log', rows, oldSize), events];
	}

	async function submitBoth(payload, status) {
		for (const node of ['cf', 'vercel']) assert.equal((await f.wire(node, 'witness/submit-sth', payload)).status, status);
	}

	await assert.rejects(f.client.fetchWitnessedFreshness(opts));
	const account = randomBytes(32);
	const signer = generateHybridSignKeyPair();
	const first = append(account, signer, 1, new Uint8Array(48));
	const one = submit(0, [first]);
	await submitBoth(one, 200);
	const initial = await f.client.fetchWitnessedFreshness(opts);
	assert.deepEqual(initial.sth, one[0]);
	opts.previous = initial;
	assert.deepEqual(await f.client.fetchWitnessedFreshness(opts), initial);
	jump(300001);
	await f.renewCf();
	const refreshed = await f.client.fetchWitnessedFreshness(opts);
	assert.equal(refreshed.statements[0][0][2], 2);
	assert.ok(refreshed.statements[0][0][3] > initial.statements[0][0][3]);
	opts.previous = refreshed;
	f.intercept = (node, action, _req, invoke) => action === 'witness/freshness' && node === 'cf' ? reply([initial.sth, initial.statements[0]]) : invoke();
	await assert.rejects(f.client.fetchWitnessedFreshness(opts));
	f.intercept = null;
	for (const index of [2, 3]) {
		const fork = [...one[0][0]];
		fork[index] = randomBytes(32);
		await submitBoth([sign(fork), [], []], 400);
	}
	const second = append(account, signer, 2, hashStructure(first[0]));
	const other = append(randomBytes(32), generateHybridSignKeyPair(), 1, new Uint8Array(48));
	const three = submit(1, [second, other]);
	const bad = structuredClone(three);
	bad[2][1][3][0][0] ^= 1;
	await submitBoth(bad, 400);
	await submitBoth([three[0], [randomBytes(32)], three[2]], 400);
	await submitBoth([one[0], [], []], 200);
	await submitBoth(three, 200);
	opts.consistency = async () => three[1];
	const newest = await f.client.fetchWitnessedFreshness(opts);
	assert.equal(newest.statements[0][0][2], 3);
	assert.equal(newest.sth[0][1], 3);
	await submitBoth(one, 400);
	await assert.rejects(f.client.fetchWitnessedFreshness({ ...opts, now: Date.now() + 360001 }));
	await assert.rejects(f.client.fetchWitnessedFreshness({ ...opts, now: Date.now() - 61000 }));
	f.intercept = (node, action, _req, invoke) => action === 'witness/freshness' && node === 'cf' ? reply([refreshed.sth, refreshed.statements[0]]) : invoke();
	await assert.rejects(f.client.fetchWitnessedFreshness({ ...opts, previous: null }));
});

test('witness enforces generation progression and verifies a pure full-device insertion at equal securityRev', async t => {
	const f = await setup(t);
	const opts = f.freshOpts();
	const account = randomBytes(32);
	const key = smtKey(f.origin, 'kt-account', account);
	const signer = generateHybridSignKeyPair();
	const tree = new SparseMerkleTree(f.origin, 'kt-account');
	const devices = ['a', 'c'].map(id => [id, randomBytes(48), 'active']);
	const value = [1, 1, hashStructure(signer.publicKey), 3, randomBytes(48), 4, T(f.origin, 'device', devices), randomBytes(32), randomBytes(32)];

	function event(kind, fields, previous) {
		const row = [kind, account, 1, fields[0], previous, sha384(domainEncode(f.origin, 'directory-value', [fields]))];
		const sig = hybridSign(f.origin, 'kt-event', [opts.logId, ...row], signer.secretKey);
		return [[...row, hashStructure(sig)], fields, signer.publicKey, sig, tree.proof(key)[3]];
	}

	async function submit(rows, evt, expected) {
		tree.set(key, evt[1]);
		const body = [opts.logId, rows.length, T(f.origin, 'kt-log', rows), tree.root, opts.keyId];
		const payload = [[body, hybridSign(f.origin, 'kt-sth', body, f.directory.secretKey)], buildConsistencyProof(f.origin, 'kt-log', rows, rows.length - 1), [evt]];
		assert.equal((await f.wire('cf', 'witness/submit-sth', payload)).status, expected);
	}

	const first = event('register', value, new Uint8Array(48));
	await submit([first[0]], first, 200);
	const previous = hashStructure(first[0]);
	const updated = [...value];
	updated[0]++;

	async function update(kind, fields, proof, status) {
		tree.set(key, value);
		const next = event(kind, fields, previous);
		if (proof) next.push(proof);
		await submit([first[0], next[0]], next, status);
	}

	function certificate(role) {
		const body = [f.userId, 1, 'b', role, generateHybridSignKeyPair().publicKey, xwingKeyGenFromSeed(randomBytes(32)).publicKey, 1, 4102444800000, 1];
		return [body, hybridSign(f.origin, 'device', body, signer.secretKey)];
	}

	const hashes = devices.map(row => T(f.origin, 'device', [row]));
	const cert = certificate('full');
	const proof = [cert, hashes, 1, ...devices];
	const nextRoot = T(f.origin, 'device', [...devices, ['b', hashStructure(cert), 'active']]);
	const additive = updated.with(6, nextRoot);
	await update('update', updated.with(3, 2).with(5, 5), null, 400);
	await update('update', updated.with(5, 3), null, 400);
	for (const i of [3, 4, 7, 8]) {
		const changed = i === 3 ? 4 : randomBytes(i === 4 ? 48 : 32);
		await update('add-full-device', additive.with(i, changed), proof, 400);
	}
	for (const kind of ['update', 'inbox', 'revoke-device', 'delegation']) await update(kind, additive, proof, 400);
	const delegated = certificate('delegated');
	await update('add-full-device', updated.with(6, T(f.origin, 'device', [...devices, ['b', hashStructure(delegated), 'active']])), proof.with(0, delegated), 400);
	await update('add-full-device', updated.with(6, T(f.origin, 'device', [['b', hashStructure(cert), 'active']])), proof, 400);
	await update('add-full-device', additive, proof.with(1, hashes.slice(1)), 400);
	await update('add-full-device', additive, proof, 200);
});
