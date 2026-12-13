/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import * as hl from '../built/index.js';
import { demoAttachment, fixed, origin, sampleShares, users } from './fixtures.mjs';

test('TOPRF reconstructs registration output for all node pairs and rejects single, forged and repeated shares', () => {
	const { split, blind, responses, y } = sampleShares();
	for (const [i, j] of [[0, 1], [1, 2], [2, 0]]) {
		assert.deepEqual(hl.combineAndUnblind(origin, blind.blindFactor, [responses[i], responses[j]], blind.blindedElement), y);
	}
	assert.notDeepEqual(hl.registrationPinOutput('004281', split.shares[0].secretShare), y);
	assert.notDeepEqual(hl.registrationPinOutput('004282', split.secret), y);
	assert.throws(() => hl.combineAndUnblind(origin, blind.blindFactor, responses.slice(0, 1), blind.blindedElement));
	assert.throws(() => hl.combineAndUnblind(origin, blind.blindFactor, [responses[0], responses[0]], blind.blindedElement));
	const response = responses[0];
	for (const bad of [{ context: ['other'] }, { dleqProof: [fixed(32, 0xff), response.dleqProof[1]] }, { evaluatedElement: fixed(32, 0) }, { commitment: responses[1].commitment }]) {
		assert.throws(() => hl.combineAndUnblind(origin, blind.blindFactor, [{ ...response, ...bad }, responses[1]], blind.blindedElement));
	}
	for (const pin of ['12345', '123456\n', '１２３４５６', '12345x']) assert.throws(() => hl.blindPin(pin));
	assert.throws(() => hl.evaluateShare(origin, split.shares[0].secretShare, split.shares[0].commitment, fixed(32, 0), []));
});

test('node-specific confirm verifies the revealed key, registration generation and current challenge', async () => {
	const { y } = sampleShares();
	const key = await hl.deriveVaultResetAuthKey(y, origin, 'alice', 1, 'cf');
	const { wrappingKey, resetAuthKeys } = await hl.deriveVaultPinKeys(y, origin, 'alice', 'slot', 1, 'vault', ['vps', 'cf', 'vercel']);
	assert.deepEqual(wrappingKey, await hl.derivePinWrappingKey(y, origin, 'alice', 'slot', 1, 'vault'));
	assert.deepEqual(resetAuthKeys[1], key);
	const digest = hl.sha384(key);
	const fields = ['alice', 1, 'cf', 'req', fixed(32, 1)];
	const mac = hl.computeVaultConfirmMac(key, origin, fields);
	assert(hl.verifyVaultConfirmMac(digest, key, origin, fields, mac));
	const other = await hl.deriveVaultResetAuthKey(y, origin, 'alice', 1, 'vercel');
	assert.deepEqual(resetAuthKeys[2], other);
	assert(!hl.verifyVaultConfirmMac(digest, other, origin, fields, mac));
	assert(!hl.verifyVaultConfirmMac(hl.sha384(other), key, origin, fields, mac));
	for (let i = 0; i < fields.length; i++) {
		const bad = [...fields];
		bad[i] = 9;
		assert(!hl.verifyVaultConfirmMac(digest, key, origin, bad, mac));
	}
});

test('signed vault handshake pins the node, challenge, expiry, provider and profile', () => {
	const [root, wrong] = users();
	const client = hl.createVaultClientHello('alice', 'cf', 'provider', 'profile');
	const { hello, privateState } = hl.respondVaultServerHello(origin, client, 'cf', root.secretKey, Date.now() + 60000);
	assert.throws(() => hl.establishVaultClientSession(origin, client, hello, wrong.publicKey));
	for (const [index, value] of [[0, 'bob'], [1, 'vps'], [2, fixed(32, 1)], [6, Date.now() - 1], [7, 'other'], [8, 'other']]) {
		const bad = structuredClone(hello);
		bad[0][index] = value;
		bad[1] = hl.hybridSign(origin, 'vault-hello', bad[0], root.secretKey);
		assert.throws(() => hl.establishVaultClientSession(origin, client, bad, root.publicKey));
	}
	const connected = hl.establishVaultClientSession(origin, client, hello, root.publicKey);
	assert.throws(() => hl.establishVaultClientSession(origin, client, hello, root.publicKey));
	hl.establishVaultServerSession(origin, privateState, connected.ciphertext).close();
	assert.throws(() => hl.establishVaultServerSession(origin, privateState, connected.ciphertext));
	connected.session.close();
});

test('vault tunnel authenticates both directions, operation and contiguous record numbers', async () => {
	const [root] = users();
	const ch = hl.createVaultClientHello('alice', 'cf', 'provider', 'profile');
	const { hello: sh, privateState } = hl.respondVaultServerHello(origin, ch, 'cf', root.secretKey, Date.now() + 60000);
	const { session: client, ciphertext } = hl.establishVaultClientSession(origin, ch, sh, root.publicKey);
	const server = hl.establishVaultServerSession(origin, hl.decodeCbor(hl.encodeCbor(privateState)), ciphertext);
	const payload = fixed(32, 4);
	const first = await hl.encryptVaultRecord(client, 'eval', payload);
	const next = await hl.encryptVaultRecord(client, 'confirm', payload);
	await assert.rejects(hl.decryptVaultRecord(server, 'confirm', next));
	await assert.rejects(hl.decryptVaultRecord(client, 'eval', first));
	await assert.rejects(hl.decryptVaultRecord(server, 'confirm', first));
	const bad = structuredClone(first);
	bad[1][2][0] ^= 1;
	await assert.rejects(hl.decryptVaultRecord(server, 'eval', bad));
	assert.deepEqual(await hl.decryptVaultRecord(server, 'eval', first), payload);
	await assert.rejects(hl.decryptVaultRecord(server, 'eval', first));
	const resumed = hl.resumeVaultSession(hl.decodeCbor(hl.encodeCbor(server.suspend())));
	await assert.rejects(hl.decryptVaultRecord(server, 'confirm', next));
	await assert.rejects(hl.decryptVaultRecord(resumed, 'eval', first));
	assert.deepEqual(await hl.decryptVaultRecord(resumed, 'confirm', next), payload);
	const reply = await hl.encryptVaultRecord(resumed, 'eval', payload);
	assert.deepEqual(await hl.decryptVaultRecord(client, 'eval', reply), payload);
	client.close();
	resumed.close();
	await assert.rejects(hl.encryptVaultRecord(resumed, 'eval', payload));
});

function staging() {
	const staged = [];
	const result = { data: [], aborted: false };
	return { result, sink: {
		stage(chunk) { staged.push(chunk); },
		commit() { result.data = staged; },
		abort() { staged.length = 0; result.aborted = true; },
	} };
}

test('attachment stream boundaries, fragmented input, exact full chunks and empty final chunk', async () => {
	for (const length of [0, 1, hl.CHUNK_SIZE, hl.CHUNK_SIZE + 1, hl.CHUNK_SIZE * 4, hl.CHUNK_SIZE * 4 + 1]) {
		const data = fixed(length, 117);
		const cap = hl.generateFileCapability();
		const frames = [];
		const { manifest, fileHash } = await hl.encryptAttachment(origin, cap, 'original', length, [data.subarray(0, 9), data.subarray(9)], frame => frames.push(frame));
		assert.equal(manifest[3], Math.max(1, Math.ceil(length / hl.CHUNK_SIZE)));
		const plain = createHash('sha384').update(hl.domainEncode(origin, 'file-hash', [cap[0], 'original', cap[2], length])).update(data);
		const cipher = createHash('sha384');
		for (const frame of frames) {
			const prefix = Buffer.alloc(4);
			prefix.writeUInt32BE(frame.length);
			cipher.update(prefix).update(frame);
		}
		assert.deepEqual(fileHash, new Uint8Array(plain.digest()));
		assert.deepEqual(manifest[4], new Uint8Array(cipher.digest()));
		const { result, sink } = staging();
		await hl.decryptAttachment(origin, cap, manifest, fileHash, frames, sink);
		assert.deepEqual(hl.concat(...result.data), data);
	}
});

test('attachment truncation, reorder, duplicate, key/salt change, frame damage and cross-stream substitution abort publication', async () => {
	const { cap, frames, manifest, fileHash } = await demoAttachment('thumbnail', fixed(hl.CHUNK_SIZE + 9, 8));
	const bad = structuredClone(frames);
	bad[1][45] ^= 1;
	for (const [capability, meta, digest, input] of [
		[cap, manifest, fileHash, frames.slice(0, 1)], [cap, manifest, fileHash, [...frames].reverse()], [cap, manifest, fileHash, [...frames, frames[0]]],
		[cap, manifest, fileHash, bad], [cap, manifest, fixed(48, 2), frames], [[cap[0], cap[1], fixed(32, 1)], manifest, fileHash, frames],
		[[cap[0], fixed(32, 8), cap[2]], manifest, fileHash, frames], [cap, [manifest[0], 'original', ...manifest.slice(2)], fileHash, frames],
	]) {
		const { result, sink } = staging();
		await assert.rejects(hl.decryptAttachment(origin, capability, meta, digest, input, sink));
		assert(result.aborted);
		assert.deepEqual(result.data, []);
	}
	await assert.rejects(hl.encryptAttachment(origin, cap, 'original', 1, [], () => undefined));
	await assert.rejects(hl.encryptAttachment(origin, cap, 'original', 0, [fixed(1, 1)], () => undefined));
});

test('DLEQ verification binds the origin independently of the request context and rejects forged in-range proofs', () => {
	const { responses: [s, s2], blind } = sampleShares();
	const fields = [s.commitment, blind.blindedElement, s.evaluatedElement, s.dleqProof, s.context];
	assert.ok(hl.verifyDleqProof(origin, ...fields));
	assert.equal(hl.verifyDleqProof('https://other.example', ...fields), false);
	const forgedC = [Uint8Array.from(s.dleqProof[0]), s.dleqProof[1]];
	forgedC[0][0] ^= 1;
	const forgedS = [s.dleqProof[0], Uint8Array.from(s.dleqProof[1])];
	forgedS[1][0] ^= 1;
	assert.equal(hl.verifyDleqProof(origin, s.commitment, blind.blindedElement, s.evaluatedElement, forgedC, s.context), false);
	assert.equal(hl.verifyDleqProof(origin, s.commitment, blind.blindedElement, s.evaluatedElement, forgedS, s.context), false);
	assert.equal(hl.verifyDleqProof(origin, s.commitment, blind.blindedElement, s.evaluatedElement, [fixed(32, 0), fixed(32, 0)], s.context), false);
	assert.equal(hl.verifyDleqProof(origin, s.commitment, blind.blindedElement, s2.evaluatedElement, s.dleqProof, s.context), false);
});
