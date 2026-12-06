/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { sealWithSaltForTesting } from '../built/testing.js';
import * as hl from '../built/index.js';
import { systemEntropy } from '../built/entropy.js';
import { demoAttachment, encoded, fixed, hex, messageFixture, origin, sampleShares } from './fixtures.mjs';

// Test-only deterministic randomness. Restore the host CSPRNG even if a vector fails.
export async function heartlinkVectors() {
	const original = systemEntropy.fill;
	let counter = 0;
	systemEntropy.fill = target => {
		for (let offset = 0; offset < target.length; offset += 32) {
			const block = hl.sha256(hl.encodeCbor(['heartlink-v1-test-only', counter++]));
			target.set(block.subarray(0, Math.min(32, target.length - offset)), offset);
		}
		return target;
	};
	try {
		return await cases();
	} finally {
		systemEntropy.fill = original;
	}
}

async function cases() {
	const attachment = await demoAttachment();
	const thumb = await demoAttachment('thumbnail', new Uint8Array());
	const dm = await messageFixture(false, [attachment.descriptor, thumb.descriptor], [attachment.cap, thumb.cap]);
	const reply = await messageFixture(true, [], [], dm);
	const fields = [1, '账号', Uint8Array.of(0, 255), null, true, 0xffffffffffffffffn];
	const seal = await sealWithSaltForTesting(dm.ek, origin, fields, hl.encodeCbor(fields), fixed(16, 11));
	const rows = [[1], [2], [3], [4], [5]];
	const grants = [['alice', 'a', 'desk-a', fixed(48, 1)], ['alice', 'b', 'desk-b', fixed(48, 2)]];
	const tree = new hl.SparseMerkleTree(origin, 'kt-conv');
	const empty = hex(tree.root);
	const key = hl.smtKey(origin, 'kt-conv', dm.id);
	tree.set(key, [hl.T(origin, 'grant-access', grants)]);
	const smt = { empty, root: hex(tree.root), inclusion: encoded(tree.proof(key)), absence: encoded(tree.proof(fixed(32, 2))) };
	const { blind, responses, y, split } = sampleShares();
	const reset = await hl.deriveVaultResetAuthKey(y, origin, 'alice', 1, 'cf');
	const confirm = hl.computeVaultConfirmMac(reset, origin, ['alice', 1, 'cf', 'req', fixed(32, 11)]);
	const wrap = await hl.derivePinWrappingKey(y, origin, 'alice', 'slot', 1, 'vault');
	const client = hl.createVaultClientHello('alice', 'cf', 'vault', 'v1');
	const { hello, privateState } = hl.respondVaultServerHello(origin, client, 'cf', dm.site.secretKey, 4102444800000);
	const ephemeralSeed = hex(privateState[2]);
	const session = hl.establishVaultClientSession(origin, client, hello, dm.site.publicKey);
	const server = hl.establishVaultServerSession(origin, privateState, session.ciphertext);
	const c2s = await hl.encryptVaultRecord(session.session, 'confirm', hl.encodeCbor([reset, confirm]));
	const s2c = await hl.encryptVaultRecord(server, 'confirm', hl.encodeCbor(true));
	session.session.close();
	server.close();
	const contacts = [['alice', 1, dm.sender.publicKey], ['bob', 1, dm.peer.publicKey]];
	const deleteHdr = [...reply.hdr];
	deleteHdr[5] = 'delete';
	deleteHdr[6] = reply.stamp[0][2];
	deleteHdr[10] = fixed(16, 17);
	deleteHdr[11] = 131;
	deleteHdr[12] = hl.computeWireHash(reply.wire);
	const deletion = await hl.encryptMessageWire(origin, reply.ek, deleteHdr, [[null, null], [], null], [], reply.sender.secretKey);
	const deletionBody = [...reply.stamp[0]];
	deletionBody.splice(2, 4, 'delete-bob', 3, 'delete', deleteHdr[6]);
	deletionBody.splice(9, 3, hl.computeCiphertextHash(origin, deletion), deletion[3], hl.computeWireHash(deletion));
	deletionBody[15] = reply.anchor.receiptHash;
	const deletionStamp = hl.signDeliveryStamp(origin, deletionBody, deletion, reply.site.secretKey);
	const roomId = hl.computeRoomConvId(origin, 'room-1');
	const roomEpochs = [];
	let parent = new Uint8Array(48);
	for (const generation of [1, 2]) {
		const members = generation === 1 ? [['alice', 1, 'owner', 1]] : [['alice', 1, 'owner', 1], ['bob', 1, 'member', 1]];
		const revisions = members.map(([id]) => [id, 1]).reverse();
		const roster = hl.computeRosterHash(origin, members);
		const inboxes = members.map((_, i) => hl.xwingKeyGenFromSeed(fixed(32, 30 + i)));
		const accounts = members.map(([id], i) => [id, 1, 1, hl.sha384(inboxes[i].publicKey), 1, hl.T(origin, 'device', [])]);
		const access = hl.computeAccessHash(origin, roster, revisions, accounts, [], true, 1);
		const ek = fixed(32, 40 + generation);
		const header = [roomId, generation, parent, generation, generation === 1 ? 'genesis' : 'join', revisions, roster, access, hl.computeEpochCommit(ek, origin, roomId, generation, parent, roster, access), 'desk-alice', 1];
		const envelopes = [];
		for (const [i, [id]] of members.entries()) {
			envelopes.push(await hl.wrapKey(origin, inboxes[i].publicKey, ek, ['epoch-key', hl.hashStructure(header), 'account', id, 1]));
		}
		const manifest = members.map(([id], i) => ['account', id, 1, hl.hashStructure(envelopes[i])]);
		const commit = hl.buildEpochCommit(origin, header, hl.hashStructure([header[4], members]), manifest, dm.sender.secretKey);
		parent = hl.hashStructure(commit);
		roomEpochs.push({ members: encoded(members), envelopes: encoded(envelopes), manifest: encoded(manifest), commit: encoded(commit), epochHash: hex(parent) });
	}

	async function messageVector(f, selected) {
		const receipt = await hl.signPeerVerifiedReceipt(origin, f.ek, f.wire, f.stamp, f.anchor, f.peerDevice, f.peer.secretKey);
		const opening = await hl.createSelectiveOpening(origin, f.ek, f.wire, f.stamp, f.anchor, selected, [f.peerDevice.userId, f.peerDevice.deviceId, f.peerDevice.directoryRev, receipt]);
		const subkeys = hl.deriveMessageSubkeys(hl.deriveMessageKey(f.ek, origin, f.hdr), origin, f.hdr);
		return { header: encoded(f.hdr), body: encoded(f.body), wire: encoded(f.wire), stamp: encoded(f.stamp), receiptHash: hex(f.anchor.receiptHash), openingKeys: [hex(subkeys.KB), hex(subkeys.KF)], opening: encoded(opening), peerReceipt: encoded(receipt) };
	}

	return {
		origin, siteKey: encoded(dm.site.publicKey), rng: 'SHA256(B(["heartlink-v1-test-only",counter++])), counter starts at 0; discard unused bytes per request',
		cbor: encoded(fields), domain: hex(hl.domainEncode(origin, 'example', fields)), hkdf: hex(hl.hkdfSha256(dm.ek, origin, 'example', fields)),
		hybrid: { publicKey: encoded(dm.sender.publicKey), edSeed: hex(fixed(32, 1)), dsaSeed: hex(fixed(32, 2)), signature: encoded(hl.hybridSign(origin, 'example', fields, dm.sender.secretKey)) },
		seal: encoded(seal), epochKey: hex(dm.ek), inboxSeed: hex(dm.inbox.secretKey), envelopeContext: encoded(dm.ctx), envelope: encoded(dm.envelope), envelopes: encoded(dm.envelopes), epochManifest: encoded(dm.rows), epoch: encoded(dm.commit), roomEpochs,
		merkle: { orderedRows: encoded(rows), empty: hex(hl.T(origin, 'kt-log', [])), singleton: hex(hl.T(origin, 'kt-log', rows.slice(0, 1))), root: hex(hl.T(origin, 'kt-log', rows)), inclusion: encoded(hl.buildInclusionProof(origin, 'kt-log', rows, 3)), prefixRoot: hex(hl.T(origin, 'kt-log', rows.slice(0, 3))), consistency: encoded(hl.buildConsistencyProof(origin, 'kt-log', rows, 3)), grants: encoded(grants), grantRoot: hex(hl.T(origin, 'grant-access', grants)), revokedRoot: hex(hl.T(origin, 'grant-access', grants.slice(0, 1))) }, smt,
		dm: await messageVector(dm, [attachment.cap[0]]), reply: await messageVector(reply, []), deletion: { wire: encoded(deletion), stamp: encoded(deletionStamp), receiptHash: hex(hl.computeReceiptHash(deletionStamp)) },
		toprf: { pin: '004281', secret: hex(split.secret), blind: hex(blind.blindFactor), blinded: hex(blind.blindedElement), shares: responses.map(r => encoded([r.index, r.secretShare, r.commitment, r.context, r.evaluatedElement, r.dleqProof])), output: hex(y), wrappingKey: hex(wrap), reset: hex(reset), confirm: hex(confirm) },
		channel: { ephemeralSeed, hello: encoded(hello), ciphertext: hex(session.ciphertext), c2s: encoded(c2s), s2c: encoded(s2c) },
		attachments: [attachment, thumb].map(a => ({ capability: encoded(a.cap), descriptor: encoded(a.descriptor), frames: a.frames.map(hex) })),
		ckv: { publicCode: hl.formatPublicContactCode(origin, contacts[0]), compare: hex(hl.computeCompareDigest(origin, ...contacts)), qr: hex(hl.encodeContactQrPayload(origin, ...contacts)) },
	};
}
