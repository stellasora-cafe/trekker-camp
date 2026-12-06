/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computeAuthStateHash, computeDmConvId, computeReceiptHash, domainEncode, fromBase64Url, hashStructure, hybridVerify, sameCbor, sha384, smtKey, T, toBase64Url, verifySelectiveOpening, verifySmtProof } from '@trekker-camp/heartlink-crypto';
import type { Cbor, DeliveryStamp, DirectoryRev, OpeningAnchor, PeerDevice, SelectiveOpening } from '@trekker-camp/heartlink-crypto';
import type { EntityManager } from 'typeorm';
import { HeartlinkConversationEpoch, HeartlinkDevice, HeartlinkIdentity, HeartlinkKeyEnvelope, HeartlinkKtHead, HeartlinkKtLog } from '@/models/_.js';
import type { HeartlinkKeyService } from './HeartlinkKeyService.js';
import type { CaseSlot } from './case-window.js';
import { binary, check, integer, pack, pair, tuple, unpack } from './protocol.js';

export async function fullDevice(tx: EntityManager, userId: string, deviceId: string) {
	const device = await tx.findOneBy(HeartlinkDevice, { userId, deviceId, kind: 'full' });
	const identity = await tx.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
	check(device && !device.revokedAt && identity && device.identityGen === identity.identityGen, 'scope');
	const [cert] = tuple(unpack(device.ownerCert), 2);
	const [, , , , , , start, end] = tuple(cert, 9);
	check(integer(start) <= Date.now() && integer(end) > Date.now(), 'scope');
	return { device, identity };
}

async function verifiedDirectorySnapshot(tx: EntityManager, keys: HeartlinkKeyService, log: HeartlinkKtLog) {
	const event = unpack(log.event);
	check(Array.isArray(event));
	const [raw, value, publicKey, signature, path] = event;
	const entry = tuple(raw, 7);
	const fields = tuple(value, 9);
	const [ik, inbox, rows] = tuple(unpack(log.snapshot), 3);
	check(typeof ik === 'string' && typeof inbox === 'string' && Array.isArray(rows) && sameCbor(publicKey, unpack(ik)) && Array.isArray(path));
	const inboxBundle = tuple(unpack(inbox), 8);
	check(inboxBundle[0] === log.userId && hybridVerify(keys.origin, 'inbox', inboxBundle.slice(0, 7), pair(inboxBundle[7]), pair(publicKey)));
	check(fields[0] === log.directoryRev && fields[5] === log.securityRev && sameCbor(fields[2], hashStructure(publicKey)) && sameCbor(fields[4], hashStructure(inboxBundle)) &&
		sameCbor(fields[6], T(keys.origin, 'device', rows.map(r => tuple(r, 3)))) && sameCbor(entry[5], sha384(domainEncode(keys.origin, 'directory-value', [value]))));
	const site = pair(unpack(keys.publicKeys().directory));
	const head = await tx.findOneBy(HeartlinkKtHead, { logId: 'heartlink-directory-v1', treeSize: String(BigInt(log.leafIndex) + 1n) });
	check(head, 'material');
	const [sth, sig] = tuple(unpack(head.signedHead), 2);
	const [id, size, , mapRoot] = tuple(sth, 5);
	check(id === head.logId && BigInt(integer(size)) === BigInt(head.treeSize) && hybridVerify(keys.origin, 'kt-sth', sth, pair(sig), site));
	const key = smtKey(keys.origin, 'kt-account', binary(entry[1], 32));
	check(verifySmtProof(keys.origin, 'kt-account', key, value, ['kt-account', key, value, path.map(v => binary(v, 32))], binary(mapRoot, 32)));
	check(sameCbor(entry[6], hashStructure(signature)) && hybridVerify(keys.origin, 'kt-event', [id, ...entry.slice(0, 6)], pair(signature), entry[0] === 'reset' ? site : pair(publicKey)));
	return { ik, inbox, rows };
}

export async function freezeAuth(tx: EntityManager, keys: HeartlinkKeyService, convId: string, slot: CaseSlot) {
	if (slot.kind !== 'message' || !slot.stampBody || !slot.serverStamp) return null;
	const stamp = tuple(unpack(slot.stampBody), 17);
	const [userId, deviceId] = stamp.slice(6, 8);
	const revisions = stamp[13] as DirectoryRev;
	check(typeof userId === 'string' && typeof deviceId === 'string');
	const rev = revisions.find(([id]) => id === userId);
	if (!rev || !slot.epoch) return null;
	const log = await tx.findOneBy(HeartlinkKtLog, { userId, directoryRev: integer(rev[1]) });
	const device = await tx.findOneBy(HeartlinkDevice, { userId, deviceId });
	const epoch = await tx.findOneBy(HeartlinkConversationEpoch, { convId, epoch: slot.epoch });
	if (!log || !epoch) return null;
	const { ik, inbox, rows } = await verifiedDirectorySnapshot(tx, keys, log);
	const manifest = unpack(epoch.manifest);
	const header = tuple(tuple(manifest, 4)[0], 11);
	check(sameCbor(hashStructure(manifest), stamp[12]) && sameCbor(header[7], fromBase64Url(epoch.accessHash)) && epoch.stampBody && epoch.serverStamp && keys.verifyControl(unpack(epoch.stampBody), unpack(epoch.serverStamp)), 'material');
	const historical = log.grantSnapshot ? unpack(log.grantSnapshot) : [];
	const delegated = Array.isArray(historical) && historical.find(r => Array.isArray(r) && tuple(tuple(r[1], 2)[0], 16)[5] === deviceId);
	if (delegated) {
		check(Array.isArray(delegated));
		const cert = delegated[1];
		const [body, signature] = tuple(cert, 2);
		const fields = tuple(body, 16);
		check(fields[0] === 1 && fields[1] === keys.origin && fields[2] === userId && fields[4] === delegated[0] && typeof fields[4] === 'string');
		check(await tx.existsBy(HeartlinkKeyEnvelope, { convId, epoch: slot.epoch, recipientKind: 'agent', recipientId: fields[4] }), 'material');
		if (fields[10] === 'allowlist_peers') {
			check(Array.isArray(delegated[2]), 'material');
			const peers = delegated[2].map(r => {
				const [peer, salt] = tuple(r, 2);
				check(typeof peer === 'string' && typeof salt === 'string');
				return [peer, binary(fromBase64Url(salt), 32)] as const;
			});
			check(sameCbor(fields[11], T(keys.origin, 'allow-peer', peers)) && peers.some(([peer]) => toBase64Url(computeDmConvId(keys.origin, userId, peer)) === convId));
		} else check(fields[10] === 'all_dms' && sameCbor(fields[11], []) || fields[10] === 'single_conversation' && sameCbor(fields[11], [convId]));
		check(fields[9] === 'read_write' && integer(fields[13]) <= integer(stamp[8]) && integer(stamp[8]) < integer(fields[14]) &&
			hybridVerify(keys.origin, 'delegation', body, pair(signature), pair(unpack(ik))));
		const auth = computeAuthStateHash(keys.origin, userId, integer(fields[3]), pair(unpack(ik)), deviceId, cert,
			binary(stamp[12], 48), fromBase64Url(epoch.accessHash), revisions, log.securityRev);
		check(sameCbor(auth, stamp[14]) && epoch.commitHash === toBase64Url(binary(stamp[12], 48)));
		return pack([[unpack(ik), unpack(inbox), cert], [unpack(epoch.manifest), unpack(epoch.membershipAuth), unpack(log.event)], fields[6], auth]);
	}
	if (!device) return null;
	const cert = unpack(device.ownerCert);
	const signed = tuple(cert, 2);
	check(rows.some(r => sameCbor(r, [deviceId, hashStructure(cert), 'active'])));
	check(hybridVerify(keys.origin, 'device', signed[0], pair(signed[1]), pair(unpack(ik))));
	const fields = tuple(signed[0], 9);
	check(fields[0] === userId && fields[2] === deviceId && fields[3] === 'full' && integer(fields[6]) <= integer(stamp[8]) && integer(stamp[8]) < integer(fields[7]));
	const auth = computeAuthStateHash(keys.origin, userId, integer(fields[1]), pair(unpack(ik)), deviceId, cert, binary(stamp[12], 48),
		fromBase64Url(epoch.accessHash), revisions, log.securityRev);
	check(sameCbor(auth, stamp[14]) && epoch.commitHash === toBase64Url(binary(stamp[12], 48)));
	return pack([[unpack(ik), unpack(inbox), cert], [unpack(epoch.manifest), unpack(epoch.membershipAuth), unpack(log.event)], fields[4], auth]);
}

export async function verifyDisclosure(tx: EntityManager, keys: HeartlinkKeyService, users: [string, string], slot: CaseSlot,
	history: string | null, opening: SelectiveOpening, frames: (id: Uint8Array) => AsyncIterable<Uint8Array>) {
	check(history && slot.stampBody && slot.serverStamp, 'material');
	const [chain, epoch, dk, auth] = tuple(unpack(history), 4);
	const stamp = [tuple(unpack(slot.stampBody), 17) as DeliveryStamp[0], pair(unpack(slot.serverStamp))] as const;
	check(sameCbor(stamp, [opening[1], opening[2]]) && opening[1][2] === slot.messageId && String(opening[1][3]) === slot.convSeq, 'tampered');
	const anchor: OpeningAnchor = { actorCertChain: chain, epochAuthProof: epoch, dmUsers: users, deviceKey: pair(dk),
		siteKey: pair(unpack(keys.publicKeys().delivery)), authStateHash: binary(auth, 48), receiptHash: computeReceiptHash(stamp) };
	let peer: PeerDevice | undefined;
	if (opening[8]) {
		const [userId, deviceId, directoryRev] = opening[8];
		const { device, identity } = await fullDevice(tx, userId, deviceId);
		const historical = await tx.findOneBy(HeartlinkKtLog, { userId, directoryRev: integer(directoryRev) });
		check(historical && directoryRev <= identity.directoryRev, 'tampered');
		const { rows } = await verifiedDirectorySnapshot(tx, keys, historical);
		check(Array.isArray(rows) && rows.some(row => sameCbor(row, [deviceId, hashStructure(unpack(device.ownerCert)), 'active'])), 'tampered');
		peer = { userId, deviceId, directoryRev, publicKey: pair(unpack(device.signPk)), active: true, full: true };
	}
	return verifySelectiveOpening(keys.origin, opening, anchor, { peer, frames });
}

export function encodeRequest(fields: Record<string, unknown>): Cbor {
	return Object.entries(fields).filter(([k, v]) => !['i', 'signature', 'appealTicket', 'agentProof'].includes(k) && v !== undefined)
		.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, v as Cbor]);
}
