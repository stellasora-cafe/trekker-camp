/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { compareBytes, computeDmConvId, concat, domainEncode, encodeCbor, fromBase64Url, hashStructure, hybridVerify, sha256, sha384, smtKey, SparseMerkleTree, T, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Cbor } from '@trekker-camp/heartlink-crypto';
import { In, IsNull } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { HeartlinkAgentDelegation, HeartlinkDevice, HeartlinkKtHead, HeartlinkKtLog, HeartlinkKtNode } from '@/models/_.js';
import type { HeartlinkIdentity } from '@/models/_.js';
import type { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { binary, check, pack, pair, tuple, unpack } from './protocol.js';

export const logId = 'heartlink-directory-v1';
const inner = (a: Uint8Array, b: Uint8Array) => sha256(concat(Uint8Array.of(1), a, b));

export async function directoryGrants(tx: EntityManager, origin: string, identity: HeartlinkIdentity) {
	const grants = await tx.findBy(HeartlinkAgentDelegation, { userId: identity.userId, identityGen: identity.identityGen, revokedAt: IsNull() });
	const all: Cbor[][] = [];
	const specific = new Map<string, Cbor[][]>();
	const tree = new SparseMerkleTree(origin, 'kt-conv');
	for (const grant of grants) {
		const row = [grant.userId, grant.delegationId, grant.agentDeviceId, hashStructure(unpack(grant.cert))];
		if (grant.scopeKind === 'all_dms') all.push(row);
		else {
			check(Array.isArray(grant.scopeValues));
			for (const value of grant.scopeValues) {
				const id = grant.scopeKind === 'single_conversation' ? value : toBase64Url(computeDmConvId(origin, grant.userId, value[0]));
				const rows = specific.get(id) ?? [];
				rows.push(row);
				specific.set(id, rows);
			}
		}
	}
	for (const [id, rows] of specific) tree.set(smtKey(origin, 'kt-conv', fromBase64Url(id)), [T(origin, 'grant-access', rows)]);
	return { all, specific, tree, grants };
}

export async function accountPath(tx: EntityManager, origin: string, key: Uint8Array) {
	const leaf = BigInt('0x' + Buffer.from(key).toString('hex')) + (1n << 256n);
	const positions = Array.from({ length: 256 }, (_, i) => String((leaf >> BigInt(i)) ^ 1n));
	const existing = await tx.findBy(HeartlinkKtNode, { position: In(positions) });
	const siblings = new Map(existing.map(node => [node.position, fromBase64Url(node.hash)]));
	const empty = new SparseMerkleTree(origin, 'kt-account').proof(key)[3];
	return positions.map((pos, i) => siblings.get(pos) ?? empty[i]);
}

async function updateMap(tx: EntityManager, origin: string, opaque: Uint8Array, value: Cbor) {
	const key = smtKey(origin, 'kt-account', opaque);
	const path = await accountPath(tx, origin, key);
	let position = BigInt('0x' + Buffer.from(key).toString('hex')) + (1n << 256n);
	let hash = sha256(concat(Uint8Array.of(0), domainEncode(origin, 'smt-leaf', ['kt-account', key, value])));
	const nodes = [{ position: String(position), hash: toBase64Url(hash) }];
	for (const sibling of path) {
		hash = position & 1n ? inner(sibling, hash) : inner(hash, sibling);
		position >>= 1n;
		nodes.push({ position: String(position), hash: toBase64Url(hash) });
	}
	await tx.upsert(HeartlinkKtNode, nodes, ['position']);
	return { path, root: hash };
}

export async function appendDirectoryEvent(tx: EntityManager, keys: HeartlinkKeyService, identity: HeartlinkIdentity,
	previousHash: string, kind: string, binding: string, opId: string, authorization: string, addedCert?: string) {
	const { origin } = keys;
	const { userId, identityGen, directoryRev, securityRev, opaqueAccountId } = identity;
	const opaque = binary(fromBase64Url(opaqueAccountId), 32);
	const ik = pair(unpack(identity.ik));
	const devices = await tx.findBy(HeartlinkDevice, { userId, identityGen });
	const rows = devices.map(d => [d.deviceId, hashStructure(unpack(d.ownerCert)), d.revokedAt ? 'revoked' : 'active'])
		.sort((a, b) => compareBytes(encodeCbor(a), encodeCbor(b)));
	const grants = await directoryGrants(tx, origin, identity);
	const value = [directoryRev, identityGen, hashStructure(ik), identity.inboxGen, hashStructure(unpack(identity.inboxBundle)), securityRev,
		T(origin, 'device', rows), T(origin, 'grant-access', grants.all), grants.tree.root];
	const core = [kind, opaque, identityGen, directoryRev, fromBase64Url(previousHash), sha384(domainEncode(origin, 'directory-value', [value]))];
	const signed = [logId, ...core];
	const actorSig = kind === 'reset' ? keys.signDirectory(signed) : pair(unpack(authorization));
	if (kind !== 'reset') check(hybridVerify(origin, 'kt-event', signed, actorSig, ik));
	const row = [...core, hashStructure(actorSig)];

	// The subject lock is already held. Allocate the global index and both roots together.
	await tx.query('SELECT pg_advisory_xact_lock(1849285, 1)');
	const last = await tx.findOne(HeartlinkKtHead, { where: { logId }, order: { treeSize: 'DESC' } });
	const index = BigInt(last?.treeSize ?? '0');
	const leafHash = T(origin, 'kt-log', [row]);
	const frontier = last ? [...unpack(last.frontier) as readonly (Uint8Array | null)[]] : [];
	let carry = leafHash;
	let level = 0;
	while (frontier[level]) {
		carry = inner(frontier[level]!, carry);
		frontier[level++] = null;
	}
	frontier[level] = carry;
	const root = frontier.reduce<Uint8Array | null>((acc, part) => part && acc ? inner(part, acc) : part ?? acc, null)!;
	const map = await updateMap(tx, origin, opaque, value);
	const head = [logId, index + 1n, root, map.root, keys.directoryKeyId];
	const event: Cbor[] = [row, value, ik, actorSig, map.path];
	if (kind === 'add-full-device' && addedCert) {
		const cert = unpack(addedCert);
		const [fields] = tuple(cert, 2);
		const deviceId = tuple(fields, 9)[2];
		const pos = rows.findIndex(r => r[0] === deviceId);
		check(pos >= 0);
		const previous = rows.filter(r => r[0] !== deviceId);
		event.push([cert, previous.map(r => T(origin, 'device', [r])), pos, previous[pos - 1] ?? null, previous[pos] ?? null]);
	}
	identity.ktRef = String(index);
	await tx.insert(HeartlinkKtLog, { userId, leafIndex: identity.ktRef, directoryRev, securityRev, opId, previousHash,
		requestHash: toBase64Url(hashStructure(binding)), event: pack(event), snapshot: pack([identity.ik, identity.inboxBundle, rows]),
		grantSnapshot: pack(grants.grants.map(g => [g.delegationId, unpack(g.cert), g.scopeValues as Cbor])), actorSig: pack(actorSig), leafHash: toBase64Url(leafHash), entryHash: toBase64Url(hashStructure(row)) });
	await tx.insert(HeartlinkKtHead, { logId, treeSize: String(index + 1n), root: toBase64Url(root), frontier: pack(frontier),
		signedHead: pack([head, keys.signDirectoryHead(head)]), createdAt: new Date() });
}
