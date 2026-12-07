/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as hl from '../built/index.js';
import { encoded, fixed, hex, origin, unhex, users } from './fixtures.mjs';
import { heartlinkVectors } from './vector-cases.mjs';

const frozen = JSON.parse(readFileSync(new URL('./vectors/v1-vectors.json', import.meta.url)));
test('a partially supported native Argon2id implementation can still unlock existing PIN slots', async t => {
	const { origin, toprf } = frozen.heartlink;
	t.mock.method(crypto.subtle, 'importKey', async () => { throw new DOMException('Unsupported key format', 'NotSupportedError'); });
	const key = await hl.derivePinWrappingKey(unhex(toprf.output), origin, 'alice', 'slot', 1, 'vault');
	assert.equal(hex(key), toprf.wrappingKey);
});

for (const [index, v] of frozen.xwing.entries()) {
	test('draft-11 Appendix C X-Wing vector ' + (index + 1), () => {
		const pair = hl.xwingKeyGenFromSeed(unhex(v.seed));
		assert.equal(hex(pair.publicKey), v.pk);
		assert.equal(hex(pair.secretKey), v.sk);
		const result = hl.xwingEncapsulateDerand(pair.publicKey, unhex(v.eseed));
		assert.equal(hex(result.ciphertext), v.ct);
		assert.equal(hex(result.sharedSecret), v.ss);
		assert.equal(hex(hl.xwingDecapsulate(pair.secretKey, result.ciphertext)), v.ss);
	});
}

test('reproduce the complete v1 protocol transcript', async () => {
	assert.deepEqual(await heartlinkVectors(), frozen.heartlink);
});

test('canonical CBOR integers, key order, UTF-8 and base64url', () => {
	const samples = [[0, '00'], [23, '17'], [24, '1818'], [255, '18ff'], [256, '190100'], [65536, '1a00010000'], [4294967296n, '1b0000000100000000'], [0xffffffffffffffffn, '1bffffffffffffffff']];
	for (const [value, expected] of samples) {
		assert.equal(encoded(value), expected);
		assert.equal(BigInt(hl.decodeCbor(unhex(expected))), BigInt(value));
	}
	const keys = new Map([['', 0], [1000, 1], [false, 2]]);
	assert.equal(encoded(keys), 'a31903e8016000f402');
	for (const s of ['\uFEFFtext', 'e\u0301', 'é', '💠']) assert.equal(hl.decodeCbor(hl.encodeCbor(s)), s);
	assert.equal(hl.toBase64Url(unhex('ffeffa')), '_-_6');
	assert.equal(hex(hl.fromBase64Url('_-_6')), 'ffeffa');
	for (const bad of ['YQ=', 'YR', '+w', '/', 'a', 'a b', 'YQ\n']) assert.throws(() => hl.fromBase64Url(bad));
});

test('CBOR decoder rejects ambiguous and unsupported data', () => {
	for (const invalid of ['1800', '1900ff', '1a0000ffff', '1b00000000ffffffff', '5800', '9800', 'ff', '9fff', '40ff', 'f90000', '20', 'c0f6', '63eda080', '62c080', 'a201000101', 'a202000100', '5bffffffffffffffff']) {
		assert.throws(() => hl.decodeCbor(unhex(invalid)), invalid);
	}
	for (const invalid of [-1, 0.1, Infinity, NaN, 2 ** 53, 1n << 64n, undefined, {}, '\ud800', new Map([[1, true], [1n, false]])]) {
		assert.throws(() => hl.encodeCbor(invalid));
	}
});

test('CBOR byte strings are copied from offset Buffer views', () => {
	const wire = Buffer.from('ff43010203ff', 'hex').subarray(1, 5);
	const decoded = hl.decodeCbor(wire);
	wire.fill(0);
	assert.deepEqual(decoded, Uint8Array.of(1, 2, 3));
});

test('hybrid signatures bind both public keys, role, fields and origin', () => {
	const [device, other] = users();
	const fields = ['message'];
	const sig = hl.hybridSign(origin, 'role', fields, device.secretKey);
	assert.deepEqual(sig.map(value => value.length), [64, 3309]);
	assert(hl.hybridVerify(origin, 'role', fields, sig, device.publicKey));
	for (let i = 0; i < 2; i++) {
		const bad = structuredClone(sig);
		bad[i][0] ^= 1;
		assert(!hl.hybridVerify(origin, 'role', fields, bad, device.publicKey));
		const pk = [...device.publicKey];
		pk[i] = other.publicKey[i];
		assert(!hl.hybridVerify(origin, 'role', fields, sig, pk));
	}
	assert(!hl.hybridVerify(origin, 'other', fields, sig, device.publicKey));
	assert(!hl.hybridVerify('https://elsewhere.example', 'role', fields, sig, device.publicKey));
	assert(!hl.hybridVerify(origin, 'role', [], sig, device.publicKey));
});

test('Seal and Open accept offset views over fixed, shared and resizable buffers', async () => {
	const key = fixed(32, 1);
	const expected = fixed(14, 2);
	for (const allocate of [
		size => new ArrayBuffer(size),
		size => new SharedArrayBuffer(size),
		size => new ArrayBuffer(size, { maxByteLength: 2 * size }),
	]) {
		const plaintext = new Uint8Array(allocate(expected.length + 5), 2, expected.length);
		plaintext.set(expected);
		const [salt, commitment, encrypted] = await hl.seal(key, origin, [], plaintext);
		const ciphertext = new Uint8Array(allocate(encrypted.length + 5), 2, encrypted.length);
		ciphertext.set(encrypted);
		assert.deepEqual(await hl.open(key, origin, [], [salt, commitment, ciphertext]), expected);
		assert.deepEqual(plaintext, expected);
	}
});

test('Seal and Wrap bind the commitment, payload, public key and context', async () => {
	const key = fixed(32, 1);
	const text = fixed(14, 2);
	const sealed = await hl.seal(key, origin, [], text);
	assert.deepEqual(await hl.open(key, origin, [], sealed), text);
	for (const i of [0, 1, 2]) {
		const bad = structuredClone(sealed);
		bad[i][0] ^= 1;
		await assert.rejects(hl.open(key, origin, [], bad));
	}
	await assert.rejects(hl.open(fixed(32, 2), origin, [], sealed));
	await assert.rejects(hl.open(key, origin, ['else'], sealed));
	const own = hl.xwingKeyGen();
	const other = hl.xwingKeyGen();
	const ctx = ['agent', 'id', 1];
	const envelope = await hl.wrapKey(origin, own.publicKey, key, ctx);
	assert.deepEqual(await hl.unwrapKey(origin, own.secretKey, own.publicKey, envelope, ctx), key);
	for (const [sk, pk, context] of [[other.secretKey, own.publicKey, ctx], [own.secretKey, other.publicKey, ctx], [own.secretKey, own.publicKey, []]]) {
		await assert.rejects(hl.unwrapKey(origin, sk, pk, envelope, context), /Opening failed/);
	}
	assert.throws(() => hl.xwingEncapsulate(fixed(1216, 0)));
	assert.throws(() => hl.xwingDecapsulate(own.secretKey, fixed(1119, 0)));
	// Low-order X25519 ciphertext must implicitly reject without throwing (X-Wing draft-11).
	const lowOrderCt = hl.concat(envelope[0].subarray(0, 1088), fixed(32, 0));
	const implicit = hl.xwingDecapsulate(own.secretKey, lowOrderCt);
	assert.equal(implicit.length, 32);
	assert.deepEqual(hl.xwingDecapsulate(own.secretKey, lowOrderCt), implicit);
	await assert.rejects(hl.unwrapKey(origin, own.secretKey, own.publicKey, [lowOrderCt, envelope[1]], ctx), /Opening failed/);
	// verifyDeviceInsertion rejects malformed newRow structures.
	const emptyDeviceRoot = hl.T(origin, 'device', []);
	assert.equal(hl.verifyDeviceInsertion(origin, emptyDeviceRoot, emptyDeviceRoot, ['only-two', 'fields'], [], 0, null, null), false);
	assert.equal(hl.verifyDeviceInsertion(origin, emptyDeviceRoot, emptyDeviceRoot, [123, fixed(48, 1), 'active'], [], 0, null, null), false);
});

test('RFC 9162 inclusion and consistency for every prefix and index through 24 leaves', () => {
	const rows = Array.from({ length: 24 }, (_, i) => ['add', 24 - i]);
	for (let size = 0; size <= rows.length; size++) {
		const current = rows.slice(0, size);
		const root = hl.T(origin, 'kt-log', current);
		for (let i = 0; i < size; i++) {
			const path = hl.buildInclusionProof(origin, 'kt-log', current, i);
			assert(hl.verifyInclusionProof(origin, 'kt-log', current[i], i, size, path, root));
			assert(!hl.verifyInclusionProof(origin, 'kt-log', current[i], i, size, [...path, root], root));
			assert(!hl.verifyInclusionProof(origin, 'other', current[i], i, size, path, root));
		}
		for (let oldSize = 0; oldSize <= size; oldSize++) {
			const oldRoot = hl.T(origin, 'kt-log', current.slice(0, oldSize));
			const path = hl.buildConsistencyProof(origin, 'kt-log', current, oldSize);
			assert(hl.verifyConsistencyProof(oldSize, size, oldRoot, root, path));
			assert(!hl.verifyConsistencyProof(oldSize, size, oldRoot, root, [...path, root]));
			assert(!hl.verifyConsistencyProof(oldSize, size, fixed(32, 0), root, path));
			if (path.length) assert(!hl.verifyConsistencyProof(oldSize, size, oldRoot, root, path.slice(1)));
		}
	}
});

test('list roots sort encoded rows and reject duplicate logical keys', () => {
	const grants = [['a', 'x', 1], ['a', 'y', 2]];
	assert.deepEqual(hl.T(origin, 'grant-access', grants), hl.T(origin, 'grant-access', [...grants].reverse()));
	assert.notDeepEqual(hl.T(origin, 'grant-access', grants), hl.T(origin, 'grant-access', grants.slice(1)));
	assert.throws(() => hl.T(origin, 'grant-access', [...grants, ['a', 'x', 2]]));
	assert.throws(() => hl.T(origin, 'device', [['a', 3], ['a', 4]]));
});

test('sparse tree inclusion, absence, deletion, path order and graph domains', () => {
	for (const tag of ['kt-account', 'kt-conv']) {
		const tree = new hl.SparseMerkleTree(origin, tag);
		const empty = tree.root;
		const key = fixed(32, 0);
		key[0] = 128;
		const other = key.slice();
		other[31] = 1;
		const value = tag === 'kt-account' ? [1, 1, fixed(48, 1), 1, fixed(48, 2), 1, fixed(32, 3), fixed(32, 4), fixed(32, 5)] : [fixed(32, 2)];
		tree.set(key, value);
		tree.set(other, value);
		const p = tree.proof(key);
		assert(hl.verifySmtProof(origin, tag, key, value, p, tree.root));
		assert(!hl.verifySmtProof(origin, tag, other, value, p, tree.root));
		assert(!hl.verifySmtProof(origin, tag, key, null, p, tree.root));
		assert(!hl.verifySmtProof(origin, tag === 'kt-account' ? 'kt-conv' : 'kt-account', key, value, p, tree.root));
		assert(!hl.verifySmtProof(origin, tag, key, value, [...p.slice(0, 3), [...p[3]].reverse()], tree.root));
		tree.set(key, null);
		assert(hl.verifySmtProof(origin, tag, key, null, tree.proof(key), tree.root));
		tree.set(other, null);
		assert.deepEqual(tree.root, empty);
	}
});

test('CBOR budgets count map keys, nested containers and flat items before allocation', () => {
	const data = hl.encodeCbor([new Map([['x', [1, 2]]])]);
	assert.deepEqual(hl.decodeCbor(data, { maxItems: 6 }), [new Map([['x', [1, 2]]])]);
	assert.throws(() => hl.decodeCbor(data, { maxItems: 5 }));
	assert.throws(() => hl.decodeCbor(data, { maxContainerLength: 1 }));
	assert.throws(() => hl.decodeCbor(data, { maxDepth: 2 }));
	assert.throws(() => hl.decodeCbor(hl.encodeCbor(Array(16384).fill(null))));
});

test('public seal generates independent salts even when passed an extra JavaScript argument', async () => {
	const salt = fixed(16, 9);
	const args = [fixed(32, 2), origin, [], fixed(32, 3), salt];
	const [first, second] = await Promise.all([hl.seal(...args), hl.seal(...args)]);
	assert.equal(first[0].length, 16);
	assert.notDeepEqual(first[0], salt);
	assert.notDeepEqual(second[0], first[0]);
	assert.equal('sealWithSaltForTesting' in hl, false);
});
