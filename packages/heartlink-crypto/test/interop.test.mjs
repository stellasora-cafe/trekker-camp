/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { argon2Sync, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, decapsulate, diffieHellman, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decode, encode } from 'cbor2';
import sodium from 'libsodium-wrappers-sumo';

const { heartlink: v, xwing } = JSON.parse(readFileSync(new URL('./vectors/v1-vectors.json', import.meta.url)));
const raw = hex => Buffer.from(hex, 'hex');
const B = value => Buffer.from(encode(structuredClone(value), { cde: true }));
const unpack = hex => decode(raw(hex), { cde: true });
const H = value => createHash('sha384').update(value).digest();
const D = (label, fields) => B(['trekker-heartlink', v.origin, 1, 1, label, fields]);

function K(key, label, ctx, size = 32) {
	assert(size <= 32);
	const prk = createHmac('sha256', H(D('salt', [label, ctx]))).update(key).digest();
	return createHmac('sha256', prk).update(D('expand', [label, ctx])).update(Buffer.of(1)).digest().subarray(0, size);
}

const pk = (prefix, key) => createPublicKey({ key: Buffer.concat([raw(prefix), key]), type: 'spki', format: 'der' });
const sk = (prefix, key) => createPrivateKey({ key: Buffer.concat([raw(prefix), key]), type: 'pkcs8', format: 'der' });

function signature(role, fields, sig, pair) {
	const input = D(role, fields);
	assert(verify(null, input, pk('302a300506032b6570032100', pair[0]), sig[0]));
	assert(verify(null, input, pk('308207b2300b0609608648016503040312038207a100', pair[1]), sig[1]));
}

function open(key, context, [salt, commitment, encrypted]) {
	const t = [context, salt];
	assert.deepEqual(K(key, 'key-commit', t), Buffer.from(commitment));
	const decipher = createDecipheriv('aes-256-gcm', K(key, 'aes', t), K(key, 'nonce', t, 12));
	decipher.setAAD(D('seal', [t, commitment]));
	decipher.setAuthTag(encrypted.slice(-16));
	return Buffer.concat([decipher.update(encrypted.slice(0, -16)), decipher.final()]);
}

function xwingDecap(seed, ciphertext) {
	const expanded = createHash('shake256', { outputLength: 96 }).update(seed).digest();
	const pq = sk('3054020100300b060960864801650304040204428040', expanded.subarray(0, 64));
	const x = sk('302e020100300506032b656e04220420', expanded.subarray(64));
	const publicX = createPublicKey(x).export({ format: 'der', type: 'spki' }).subarray(-32);
	const ctX = ciphertext.subarray(1088);
	const secretM = decapsulate(pq, ciphertext.subarray(0, 1088));
	const secretX = diffieHellman({ privateKey: x, publicKey: pk('302a300506032b656e032100', ctX) });
	return createHash('sha3-256').update(secretM).update(secretX).update(ctX).update(publicX).update(raw('5c2e2f2f5e5c')).digest();
}

test('independent CBOR and OpenSSL reproduce draft-11 decapsulation, HKDF, Seal, Wrap, signatures and Argon2id', () => {
	for (const kat of xwing) assert.equal(xwingDecap(raw(kat.seed), raw(kat.ct)).toString('hex'), kat.ss);
	const fields = unpack(v.cbor);
	assert.equal(B(fields).toString('hex'), v.cbor);
	assert.equal(D('example', fields).toString('hex'), v.domain);
	assert.equal(K(raw(v.epochKey), 'example', fields).toString('hex'), v.hkdf);
	assert.equal(open(raw(v.epochKey), fields, unpack(v.seal)).toString('hex'), v.cbor);
	signature('example', fields, unpack(v.hybrid.signature), unpack(v.hybrid.publicKey));
	const [ct, sealed] = unpack(v.envelope);
	const publicKey = createHash('shake256', { outputLength: 96 }).update(raw(v.inboxSeed)).digest();
	const kem = createPublicKey(sk('3054020100300b060960864801650304040204428040', publicKey.subarray(0, 64))).export({ type: 'spki', format: 'der' }).subarray(-1184);
	const x = createPublicKey(sk('302e020100300506032b656e04220420', publicKey.subarray(64))).export({ type: 'spki', format: 'der' }).subarray(-32);
	const ctx = ['kem', unpack(v.envelopeContext), H(Buffer.concat([kem, x])), ct];
	assert.equal(open(xwingDecap(raw(v.inboxSeed), ct), ctx, sealed).toString('hex'), v.epochKey);
	const pinSalt = K(raw(v.toprf.output), 'pin-salt', ['alice', 1], 16);
	const exported = argon2Sync('argon2id', { message: raw(v.toprf.output), nonce: pinSalt, memory: 65536, passes: 3, parallelism: 1, tagLength: 64 });
	assert.equal(K(exported, 'pin-slot', ['alice', 'slot', 1, 'vault']).toString('hex'), v.toprf.wrappingKey);
	assert.equal(K(exported, 'vault-reset', ['alice', 1, 'cf']).toString('hex'), v.toprf.reset);
});

test('independent receiver authenticates and opens both DM directions, file capabilities and receipt chain', () => {
	let previous = Buffer.alloc(48);
	for (const sample of [v.dm, v.reply]) {
		const [hdr, c, caps, ft, refs, sig] = unpack(sample.wire);
		const [stampBody, siteSig] = unpack(sample.stamp);
		const [wire, , , kb, kf, cert] = unpack(sample.opening);
		const [, , , , publicKey] = cert[0];
		signature('message', [hdr, H(B(c)), H(B(caps)), ft, refs], sig, publicKey);
		const ctx = [hdr[2], hdr[3], hdr[8], Math.floor(hdr[11] / 128)];
		let chain = K(raw(v.epochKey), 'chain', ctx);
		for (let i = 0; i < hdr[11] % 128; i++) chain = createHmac('sha256', chain).update(D('advance', ctx)).digest();
		const mk = K(chain, 'message', [ctx, hdr[11], hdr[10]]);
		assert.deepEqual(K(mk, 'body-key', hdr), Buffer.from(kb));
		assert.deepEqual(K(mk, 'franking-key', hdr), Buffer.from(kf));
		const body = open(kb, ['body', hdr], c);
		assert.equal(body.toString('hex'), sample.body);
		const capabilities = decode(open(K(mk, 'file-caps', hdr), ['caps', hdr], caps));
		assert.equal(capabilities.length, refs.length);
		const kfc = H(D('franking-key-commit', [hdr, kf]));
		assert.deepEqual(kfc, Buffer.from(ft[0]));
		assert.deepEqual(createHmac('sha384', kf).update(D('frank', [hdr, kfc, H(body), H(B(c)), H(B(caps))])).digest(), Buffer.from(ft[1]));
		assert.deepEqual(H(B(wire)), Buffer.from(stampBody[11]));
		assert.deepEqual(previous, Buffer.from(stampBody[15]));
		signature('delivery', stampBody, siteSig, unpack(v.siteKey));
		previous = H(B([stampBody, siteSig]));
		assert.equal(previous.toString('hex'), sample.receiptHash);
	}
	const [body, sig] = unpack(v.deletion.stamp);
	signature('delivery', body, sig, unpack(v.siteKey));
	assert.deepEqual(previous, Buffer.from(body[15]));
	assert.deepEqual(H(raw(v.deletion.wire)), Buffer.from(body[11]));
});

test('libsodium reproduces the pinned hash-to-group, registration output and each DLEQ challenge', async () => {
	await sodium.ready;
	const dst = Buffer.from('trekker-heartlink-v1-PIN-ristretto255_XMD:SHA-512_R255MAP_RO_');
	const dstPrime = Buffer.concat([dst, Buffer.of(dst.length)]);
	const digest = (...parts) => createHash('sha512').update(Buffer.concat(parts)).digest();
	const b0 = digest(Buffer.alloc(128), Buffer.from(v.toprf.pin), Buffer.of(0, 64, 0), dstPrime);
	const point = sodium.crypto_core_ristretto255_from_hash(digest(b0, Buffer.of(1), dstPrime));
	const mul = sodium.crypto_scalarmult_ristretto255;
	const base = sodium.crypto_scalarmult_ristretto255_base;
	const add = sodium.crypto_core_ristretto255_add;
	const one = Buffer.alloc(32);
	one[0] = 1;
	const z = mul(raw(v.toprf.secret), point);
	assert.equal(Buffer.from(z).toString('hex'), v.toprf.output);
	const blinded = mul(raw(v.toprf.blind), point);
	assert.equal(Buffer.from(blinded).toString('hex'), v.toprf.blinded);
	const evaluated = [];
	for (const share of v.toprf.shares) {
		const [, k, pk, context, response, [c, s]] = unpack(share);
		assert.deepEqual(base(k), Uint8Array.from(pk));
		assert.deepEqual(mul(k, blinded), Uint8Array.from(response));
		const a = add(base(s), mul(c, pk));
		const b = add(mul(s, blinded), mul(c, response));
		const transcript = D('toprf-dleq', [context, [base(one), pk, blinded, response, a, b]]);
		assert.deepEqual(sodium.crypto_core_ristretto255_scalar_reduce(digest(transcript)), Uint8Array.from(c));
		evaluated.push(response);
	}
	// At x=0 the coefficients for indices 1 and 2 are 2 and -1.
	const combined = sodium.crypto_core_ristretto255_sub(add(evaluated[0], evaluated[0]), evaluated[1]);
	assert.deepEqual(mul(sodium.crypto_core_ristretto255_scalar_invert(raw(v.toprf.blind)), combined), z);
});

test('independent vault endpoint authenticates handshake, both record directions and confirm', () => {
	const [hello, signaturePair] = unpack(v.channel.hello);
	signature('vault-hello', hello, signaturePair, unpack(v.siteKey));
	const ct = raw(v.channel.ciphertext);
	const ss = xwingDecap(raw(v.channel.ephemeralSeed), ct);
	const transcript = H(B([hello, signaturePair, ct]));
	for (const direction of ['c2s', 's2c']) {
		const [number, sealed] = unpack(v.channel[direction]);
		const key = K(ss, 'vault-' + direction, transcript);
		const clear = decode(open(key, [hello[1], hello[4], direction, number, 'confirm', hello[0]], sealed));
		if (direction === 's2c') {
			assert.equal(clear, true);
		} else {
			const [reset, mac] = clear;
			const pinSalt = K(raw(v.toprf.output), 'pin-salt', ['alice', 1], 16);
			const stretched = argon2Sync('argon2id', { message: raw(v.toprf.output), nonce: pinSalt, memory: 65536, passes: 3, parallelism: 1, tagLength: 64 });
			assert.deepEqual(Buffer.from(reset), K(stretched, 'vault-reset', ['alice', 1, 'cf']));
			assert.deepEqual(Buffer.from(mac), createHmac('sha256', reset).update(D('vault-confirm', ['alice', 1, 'cf', 'req', Buffer.alloc(32, 11)])).digest());
		}
	}
});

test('independent attachment receiver opens original and thumbnail and checks both manifest hashes', () => {
	for (const a of v.attachments) {
		const [id, fk, salt] = unpack(a.capability);
		const [[, kind, size, count, cipherHash], fileHash] = unpack(a.descriptor);
		const cipher = createHash('sha384');
		const file = createHash('sha384').update(D('file-hash', [id, kind, salt, size]));
		let length = 0;
		for (const [i, encoded] of a.frames.entries()) {
			const frame = raw(encoded);
			const prefix = Buffer.alloc(4);
			prefix.writeUInt32BE(frame.length);
			cipher.update(prefix).update(frame);
			const key = K(fk, 'file-part', [id, kind, i]);
			const plain = open(key, [id, kind, i, count, size, i + 1 === count], decode(frame));
			length += plain.length;
			file.update(plain);
		}
		assert.equal(length, size);
		assert.deepEqual(cipher.digest(), Buffer.from(cipherHash));
		assert.deepEqual(file.digest(), Buffer.from(fileHash));
	}
});

test('independent tree verifier reconstructs log inclusion, consistency, grant roots and both sparse paths', () => {
	const S = (...buffers) => createHash('sha256').update(Buffer.concat(buffers)).digest();
	const leaf = (tag, row) => S(Buffer.of(0), D(tag, row));
	const node = (a, b) => S(Buffer.of(1), a, b);
	const rows = unpack(v.merkle.orderedRows);
	const leaves = rows.map(row => leaf('kt-log', row));
	assert.deepEqual(S(), raw(v.merkle.empty));
	assert.deepEqual(leaves[0], raw(v.merkle.singleton));
	const [sibling, subtree, tail] = unpack(v.merkle.inclusion);
	assert.deepEqual(node(node(subtree, node(sibling, leaves[3])), tail), raw(v.merkle.root));
	const [third, fourth, left, fifth] = unpack(v.merkle.consistency);
	assert.deepEqual(node(left, third), raw(v.merkle.prefixRoot));
	assert.deepEqual(node(node(left, node(third, fourth)), fifth), raw(v.merkle.root));
	const grants = unpack(v.merkle.grants).map(row => leaf('grant-access', row));
	assert.deepEqual(node(...grants), raw(v.merkle.grantRoot));
	assert.deepEqual(grants[0], raw(v.merkle.revokedRoot));
	for (const path of [v.smt.inclusion, v.smt.absence]) {
		const [tag, key, value, siblings] = unpack(path);
		let root = value === null ? S(D('smt-empty', [tag])) : leaf('smt-leaf', [tag, key, value]);
		assert.equal(siblings.length, 256);
		for (let i = 0; i < 256; i++) {
			const right = key[31 - Math.floor(i / 8)] & (1 << (i % 8));
			root = right ? node(siblings[i], root) : node(root, siblings[i]);
		}
		assert.deepEqual(root, raw(v.smt.root));
	}
});
