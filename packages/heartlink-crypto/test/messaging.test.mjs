/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import * as hl from '../built/index.js';
import { demoAttachment, fixed, messageFixture, origin } from './fixtures.mjs';

test('offline epoch envelope and bidirectional DM evidence for both parties', async () => {
	const original = await demoAttachment();
	const thumb = await demoAttachment('thumbnail');
	const dm = await messageFixture(false, [original.descriptor, thumb.descriptor], [original.cap, thumb.cap]);
	const reply = await messageFixture(true, [], [], dm);
	assert.deepEqual(reply.hdr[4], dm.hdr[4]);
	assert.deepEqual(reply.stamp[0][15], dm.anchor.receiptHash);
	for (const [i, f] of [dm, reply].entries()) {
		const received = await hl.unwrapKey(origin, f.inbox.secretKey, f.inbox.publicKey, f.envelope, f.ctx);
		assert(hl.verifyEpochCommit(origin, f.commit, dm.sender.publicKey, received, f.rows));
		assert(!hl.verifyEpochCommit(origin, f.commit, dm.sender.publicKey, received, f.rows.slice(1)));
		assert(!hl.verifyEpochCommit(origin, f.commit, dm.sender.publicKey, fixed(32, 1), f.rows));
		const selected = i === 0 ? [original.cap[0]] : [];
		const sender = await hl.createSelectiveOpening(origin, f.ek, f.wire, f.stamp, f.anchor, selected);
		const recipient = await hl.createSelectiveOpening(origin, received, f.wire, f.stamp, f.anchor, selected);
		assert.deepEqual(sender, recipient);
		assert.equal(sender[7].length, selected.length);
		assert.deepEqual(await hl.verifySelectiveOpening(origin, sender, f.anchor, { frames: () => original.frames }), f.body);
		const receipt = await hl.signPeerVerifiedReceipt(origin, received, f.wire, f.stamp, f.anchor, f.peerDevice, f.peer.secretKey);
		assert(hl.verifyPeerVerifiedReceipt(origin, f.wire, f.stamp, f.anchor, f.peerDevice, receipt));
		for (const attrs of [{ active: false }, { full: false }, { userId: f.hdr[7] }, { deviceId: 'other' }, { directoryRev: 4 }, { publicKey: f.sender.publicKey }]) {
			assert(!hl.verifyPeerVerifiedReceipt(origin, f.wire, f.stamp, f.anchor, { ...f.peerDevice, ...attrs }, receipt));
		}
		if (i === 0) {
			await assert.rejects(hl.verifySelectiveOpening(origin, sender, f.anchor, { frames: () => thumb.frames }));
			await assert.rejects(hl.verifySelectiveOpening(origin, sender, f.anchor));
		}
	}
});

test('altering any signed component, opening key, authorization, anchor or displayed text rejects evidence', async () => {
	const f = await messageFixture();
	const valid = await hl.createSelectiveOpening(origin, f.ek, f.wire, f.stamp, f.anchor);
	for (const path of [
		[0, 0, 2], [0, 0, 4], [0, 0, 10], [0, 1, 0], [0, 1, 1], [0, 1, 2], [0, 2, 0], [0, 2, 1], [0, 2, 2],
		[0, 3, 0], [0, 3, 1], [0, 5, 0], [0, 5, 1], [1, 1], [1, 9], [1, 10, 0], [1, 11], [1, 12], [1, 14], [1, 15], [2, 0], [2, 1], [3], [4],
	]) {
		const bad = hl.decodeCbor(hl.encodeCbor(valid)); // Avoid aliasing wire fields with the receipt.
		path.reduce((value, index) => value[index], bad)[0] ^= 1;
		await assert.rejects(hl.verifySelectiveOpening(origin, bad, f.anchor), 'path ' + path);
	}
	for (let i = 0; i < f.stamp[0].length; i++) {
		const bad = structuredClone(valid);
		bad[1][i] = null === bad[1][i] ? 'bad' : null;
		await assert.rejects(hl.verifySelectiveOpening(origin, bad, f.anchor));
	}
	for (let i = 0; i < f.hdr.length; i++) {
		const bad = structuredClone(valid);
		bad[0][0][i] = null === bad[0][0][i] ? 'bad' : null;
		await assert.rejects(hl.verifySelectiveOpening(origin, bad, f.anchor));
	}
	for (const i of [5, 6, 7, 8]) {
		const bad = structuredClone(valid);
		bad[i] = [false];
		await assert.rejects(hl.verifySelectiveOpening(origin, bad, f.anchor));
	}
	await assert.rejects(hl.verifySelectiveOpening(origin, valid, f.anchor, { expectedBody: [['原文 é', null], [], null] }));
	for (const attrs of [{ receiptHash: fixed(48, 4) }, { authStateHash: fixed(48, 3) }, { dmUsers: ['bob', 'mallory'] }]) {
		await assert.rejects(hl.verifySelectiveOpening(origin, valid, { ...f.anchor, ...attrs }));
	}
	const alternative = await hl.seal(fixed(32, 7), origin, ['body', f.hdr], hl.encodeCbor([['changed', null], [], null]));
	await assert.rejects(hl.open(fixed(32, 7), origin, ['body', f.hdr], [f.wire[1][0], f.wire[1][1], alternative[2]]));
});

test('sender-signed unreadable capabilities permit only sender body verification', async () => {
	const f = await messageFixture();
	const { KB, KF } = hl.deriveMessageSubkeys(hl.deriveMessageKey(f.ek, origin, f.hdr), origin, f.hdr);
	const c = f.wire[1];
	const caps = await hl.seal(fixed(32, 9), origin, ['caps', f.hdr], hl.encodeCbor([]));
	const kfc = hl.sha384(hl.domainEncode(origin, 'franking-key-commit', [f.hdr, KF]));
	const ft = [kfc, hl.hmacSha384(KF, hl.domainEncode(origin, 'frank', [f.hdr, kfc, hl.hashStructure(f.body), hl.hashStructure(c), hl.hashStructure(caps)]))];
	const sig = hl.hybridSign(origin, 'message', [f.hdr, hl.hashStructure(c), hl.hashStructure(caps), ft, []], f.sender.secretKey);
	const wire = [f.hdr, c, caps, ft, [], sig];
	const body = [...f.stamp[0]];
	body.splice(9, 3, hl.computeCiphertextHash(origin, wire), ft, hl.computeWireHash(wire));
	const stamp = hl.signDeliveryStamp(origin, body, wire, f.site.secretKey);
	const anchor = { ...f.anchor, receiptHash: hl.computeReceiptHash(stamp) };
	const opening = [wire, ...stamp, KB, KF, anchor.actorCertChain, anchor.epochAuthProof, [], null];
	assert.deepEqual(await hl.verifySelectiveOpening(origin, opening, anchor), f.body);
	await assert.rejects(hl.decryptAndVerifyMessageWire(origin, f.ek, wire, f.sender.publicKey));
	await assert.rejects(hl.signPeerVerifiedReceipt(origin, f.ek, wire, stamp, anchor, f.peerDevice, f.peer.secretKey));
});

test('segmented chain handles skipped counters, segment boundaries and bigint limits', async () => {
	const f = await messageFixture();
	for (const n of [0, 1, 127, 128, 129, 0x7fffffffffffffffn]) {
		const hdr = [...f.hdr];
		hdr[11] = n;
		const ctx = [f.id, 1, f.hdr[8], BigInt(n) / 128n];
		let ck = hl.hkdfSha256(f.ek, origin, 'chain', ctx);
		for (let i = 0; i < Number(BigInt(n) % 128n); i++) ck = hl.hmacSha256(ck, hl.domainEncode(origin, 'advance', ctx));
		assert.deepEqual(hl.deriveMessageKey(f.ek, origin, hdr), hl.hkdfSha256(ck, origin, 'message', [ctx, n, hdr[10]]));
	}
	assert.throws(() => hl.deriveChainKey(f.ek, origin, f.id, 1, 'desk', 1n << 63n));
});

test('binary verification QR binds ordered identities, complete keys, origin and uint64 generations', async () => {
	const f = await messageFixture();
	const a = ['alice', 0xffffffffffffffffn, f.sender.publicKey];
	const b = ['bob', 2, f.peer.publicKey];
	const raw = hl.encodeContactQrPayload(origin, a, b);
	assert.deepEqual(raw, hl.encodeContactQrPayload(origin, b, a));
	assert.equal(hl.decodeAndVerifyContactQrPayload(raw, origin, a, b).length, 7);
	assert.match(hl.formatPublicContactCode(origin, a), /^HL1-(?:[A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
	for (const args of [['https://other.example', a, b], [origin, ['alice', 1, a[2]], b], [origin, ['alice', a[1], b[2]], b]]) {
		assert.throws(() => hl.decodeAndVerifyContactQrPayload(raw, ...args));
	}
	for (const index of [0, 1, 2, 3, 4, 5, 6]) {
		const payload = hl.decodeCbor(raw);
		payload[index] = null;
		assert.throws(() => hl.decodeAndVerifyContactQrPayload(hl.encodeCbor(payload), origin, a, b));
	}
	assert.throws(() => hl.encodeContactQrPayload(origin, ['人'.repeat(22), 0, a[2]], b));
	assert.throws(() => hl.encodeContactQrPayload(origin, [a[0], 1n << 64n, a[2]], b));
	assert.throws(() => hl.encodeContactQrPayload('https://' + 'a'.repeat(248), a, b));
});

test('genesis requires a 48-byte zero parent and later epochs require a non-zero parent', async () => {
	const { commit, ek, rows, sender } = await messageFixture();
	for (const [epoch, parent] of [[1, null], [1, fixed(48, 1)], [1, fixed(47, 0)], [2, fixed(48, 0)], [2, null]]) {
		const header = [...commit[0]];
		header[1] = epoch;
		header[2] = parent;
		assert.throws(() => hl.computeEpochCommit(ek, origin, header[0], epoch, parent, header[6], header[7]));
		assert.throws(() => hl.buildEpochCommit(origin, header, commit[1], rows, sender.secretKey));
		assert.equal(hl.verifyEpochCommit(origin, [header, ...commit.slice(1)], sender.publicKey, ek, rows), false);
	}
});
