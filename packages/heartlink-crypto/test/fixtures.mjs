/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '../built/index.js';

export const origin = 'https://heartlink.example';
export const fixed = (n, byte) => new Uint8Array(n).fill(byte);
export const hex = data => Array.from(data, b => b.toString(16).padStart(2, '0')).join('');
export const unhex = str => Uint8Array.from(str.match(/../g) ?? [], pair => parseInt(pair, 16));
export const encoded = data => hex(hl.encodeCbor(data));

export function users() {
	return [1, 3, 5].map(i => hl.generateHybridSignKeyPair(fixed(32, i), fixed(32, i + 1)));
}

export async function messageFixture(reverse = false, attachments = [], caps = [], previous = null) {
	const keys = users();
	const [sender, peer, site] = reverse ? [keys[1], keys[0], keys[2]] : keys;
	const [from, to] = reverse ? ['bob', 'alice'] : ['alice', 'bob'];
	const ek = fixed(32, 44);
	const id = hl.computeDmConvId(origin, from, to);
	const dir = [['bob', 3], ['alice', 2]];
	const members = ['bob', 'alice'];
	const inboxes = [8, 9].map(value => hl.xwingKeyGenFromSeed(fixed(32, value)));
	const identities = [13, 15].map(value => hl.generateHybridSignKeyPair(fixed(32, value), fixed(32, value + 1)));
	const certs = members.map((user, i) => {
		const fields = [user, 1, 'desk-' + user, 'full', keys[1 - i].publicKey, inboxes[i].publicKey, 1600000000000, 1800000000000, 1];
		return [fields, hl.hybridSign(origin, 'device', fields, identities[i].secretKey)];
	});
	const accounts = members.map((user, i) => [user, 1, 1, hl.sha384(inboxes[i].publicKey), 1, hl.T(origin, 'device', [['desk-' + user, hl.hashStructure(certs[i]), 'active']])]);
	const roster = hl.computeRosterHash(origin, members.map(user => [user, 1, 'dm', 1]));
	const access = hl.computeAccessHash(origin, roster, dir, accounts, [], false, 1);
	const epoch = [id, 1, new Uint8Array(48), 1, 'genesis', dir, roster, access, hl.computeEpochCommit(ek, origin, id, 1, new Uint8Array(48), roster, access), 'desk-alice', 1];
	const contexts = members.map(user => ['epoch-key', hl.hashStructure(epoch), 'account', user, 1]);
	const envelopes = previous?.envelopes ?? await Promise.all(inboxes.map((inbox, i) => hl.wrapKey(origin, inbox.publicKey, ek, contexts[i])));
	const rows = members.map((user, i) => ['account', user, 1, hl.hashStructure(envelopes[i])]);
	const commit = previous?.commit ?? hl.buildEpochCommit(origin, epoch, fixed(48, 0), rows, keys[0].secretKey);
	const receiver = members.indexOf(to);
	const [inbox, ctx, envelope] = [inboxes[receiver], contexts[receiver], envelopes[receiver]];
	const epochHash = hl.hashStructure(commit);
	const device = 'desk-' + from;
	const hdr = [1, 1, id, 1, epochHash, 'message', null, from, device, null, fixed(16, reverse ? 7 : 6), 130, null, null];
	const body = [[reverse ? '回信' : '原文 e\u0301', null], attachments, null];
	const wire = await hl.encryptMessageWire(origin, ek, hdr, body, caps, sender.secretKey);
	const author = members.indexOf(from);
	const cert = certs[author];
	const auth = hl.computeAuthStateHash(origin, from, 1, identities[author].publicKey, device, cert, epochHash, access, dir, 1);
	const stampBody = [origin, id, 'm-' + from, previous ? 2 : 1, 'message', null, from, device, 1700000000000, hl.computeCiphertextHash(origin, wire), wire[3], hl.computeWireHash(wire), epochHash, dir, auth, previous?.anchor.receiptHash ?? fixed(48, 0), 'site-1'];
	const stamp = hl.signDeliveryStamp(origin, stampBody, wire, site.secretKey);
	const anchor = { deviceKey: sender.publicKey, siteKey: site.publicKey, receiptHash: hl.computeReceiptHash(stamp), authStateHash: auth, dmUsers: [from, to], actorCertChain: cert, epochAuthProof: commit };
	const peerDevice = { userId: to, deviceId: 'desk-' + to, directoryRev: dir.find(([id]) => id === to)[1], publicKey: peer.publicKey, active: true, full: true };
	return { keys, sender, peer, site, ek, id, dir, rows, commit, inbox, envelope, envelopes, ctx, hdr, body, wire, stamp, anchor, peerDevice };
}

export async function demoAttachment(kind = 'original', data = Uint8Array.of(10, 0, 240)) {
	const cap = hl.generateFileCapability();
	const frames = [];
	const { manifest, fileHash } = await hl.encryptAttachment(origin, cap, kind, data.length, [data], frame => frames.push(frame));
	return { cap, frames, manifest, fileHash, descriptor: [manifest, fileHash, ['demo', 'application/octet-stream']] };
}

export function sampleShares(pin = '004281') {
	const split = hl.splitOprfSecret();
	const blind = hl.blindPin(pin);
	const responses = split.shares.map(({ index, secretShare, commitment }) => {
		const context = [origin, 'alice', 1, index, 'request-1', blind.blindedElement];
		return { index, secretShare, commitment, context, ...hl.evaluateShare(origin, secretShare, commitment, blind.blindedElement, context) };
	});
	return { split, blind, responses, y: hl.registrationPinOutput(pin, split.secret) };
}
