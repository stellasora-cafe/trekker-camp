/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { pack, unpack } from './account-keys.js';
import type { AccountKeys } from './account-keys.js';
import type { RuntimePins } from './operations.js';
import type { ApiTransport } from './transport.js';
import type { entities } from 'misskey-js';

export type Directory = entities.HeartlinkDirectoryGetResponse;
export type DirectoryValue = readonly [number, number, Uint8Array, number, Uint8Array, number, Uint8Array, Uint8Array, Uint8Array];
export const pair = (value: string) => unpack(value) as hl.HybridPair;
export const eventOf = (value: string) => unpack(value) as readonly [readonly hl.Cbor[], DirectoryValue, hl.HybridPair, hl.HybridPair];
export const deviceRows = (dir: Directory) => dir.devices.map(d => [d.deviceId, hl.hashStructure(unpack(d.ownerCert)), d.revokedAt ? 'revoked' : 'active']);

interface GrantState { delegationId: string; agentDeviceId: string; scopeKind: string; scopeValues: unknown[]; cert: string }

export function grantRoots(origin: string, userId: string, grants: GrantState[], ik: hl.HybridPair) {
	const all: hl.Cbor[][] = [];
	const specific = new Map<string, hl.Cbor[][]>();
	const tree = new hl.SparseMerkleTree(origin, 'kt-conv');
	for (const g of grants) {
		const [body, sig] = unpack(g.cert) as readonly [readonly hl.Cbor[], hl.HybridPair];
		hl.requireValid(hl.hybridVerify(origin, 'delegation', body, sig, ik) && body[1] === origin && body[2] === userId && body[4] === g.delegationId &&
			body[5] === g.agentDeviceId && body[10] === g.scopeKind);
		const row = [userId, g.delegationId, g.agentDeviceId, hl.hashStructure(unpack(g.cert))];
		if (g.scopeKind === 'all_dms') {
			hl.requireValid(hl.sameCbor(body[11], []));
			all.push(row);
		} else {
			const peers: hl.Cbor[][] = [];
			for (const value of g.scopeValues) {
				let conv: string;
				if (g.scopeKind === 'allowlist_peers') {
					hl.requireValid(Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string');
					peers.push([value[0], hl.fromBase64Url(value[1])]);
					conv = hl.toBase64Url(hl.computeDmConvId(origin, userId, value[0]));
				} else {
					hl.requireValid(g.scopeKind === 'single_conversation' && typeof value === 'string' && hl.sameCbor(body[11], [value]));
					conv = value;
				}
				const rows = specific.get(conv) ?? [];
				rows.push(row);
				specific.set(conv, rows);
			}
			if (g.scopeKind === 'allowlist_peers') hl.requireValid(hl.sameCbor(hl.T(origin, 'allow-peer', peers), body[11]));
		}
	}
	for (const [conv, rows] of specific) tree.set(hl.smtKey(origin, 'kt-conv', hl.fromBase64Url(conv)), [hl.T(origin, 'grant-access', rows)]);
	return [hl.T(origin, 'grant-access', all), tree.root];
}

export function nextDirectorySignature(account: AccountKeys, dir: Directory, kind: string, value: hl.Cbor[], secret: hl.HybridPair) {
	const [row] = eventOf(dir.kt.event);
	const fields = ['heartlink-directory-v1', kind, hl.fromBase64Url(dir.identity.opaqueAccountId), value[1], value[0], hl.hashStructure(row),
		hl.sha384(hl.domainEncode(account.origin, 'directory-value', [value]))];
	return pack(hl.hybridSign(account.origin, 'kt-event', fields, secret));
}

export class DirectoryClient {
	constructor(readonly account: AccountKeys, readonly api: ApiTransport, readonly signal: AbortSignal, private pins: RuntimePins) {}

	private async pin(name: string, wire: string, configured?: hl.HybridPair) {
		const key = pair(wire);
		hl.bytes(key[0], 32);
		hl.bytes(key[1], 1952);
		if (configured) hl.requireValid(hl.sameCbor(key, configured));
		await this.account.store.transaction('readwrite', async tx => {
			const id = 'site-key:' + name;
			const cached = await tx.get<string>(id);
			hl.requireValid(!cached || cached === wire, 'IDENTITY_CHANGED');
			tx.put(id, wire);
		});
		return key;
	}

	async siteKey(name: 'delivery' | 'moderation') {
		const configured = name === 'delivery' ? this.pins.deliveryKey : this.pins.moderation;
		if (configured) return configured;
		const cached = await this.account.store.transaction('readonly', tx => tx.get<string>('site-key:' + name));
		if (cached) return pair(cached);
		const dir = await this.get(this.account.userId);
		const key = dir.siteKeys[name];
		hl.requireValid(key);
		return pair(key);
	}

	async get(userId: string, convId?: string, afterRevision?: number, signerId?: string) {
		const { origin } = this.account;
		const headId = 'directory-head:' + userId;
		const prior = await this.account.store.transaction('readonly', tx => tx.get<{ size: number; root: Uint8Array }>(headId));
		const dir = await this.api<Directory>('heartlink/directory/get', { userId, ...(prior ? { oldTreeSize: prior.size } : {}), ...(convId ? { convId } : {}),
			...(afterRevision === undefined ? {} : { afterRevision }), ...(signerId ? { signerId } : {}) }, this.signal);
		const { identity, kt } = dir;
		const key = await this.pin('directory', dir.siteKeys.directory, this.pins.directoryKey);
		const [head, signature] = unpack(kt.signedHead) as readonly [readonly [string, number, Uint8Array, Uint8Array, string], hl.HybridPair];
		const [row, value, ik, sig] = eventOf(kt.event);
		const smtKey = hl.smtKey(origin, 'kt-account', hl.fromBase64Url(identity.opaqueAccountId));
		const [, size, index, leaf, path] = unpack(kt.inclusionProof) as readonly [string, number, number, readonly hl.Cbor[], Uint8Array[]];
		const bundle = unpack(identity.inboxBundle) as readonly hl.Cbor[];
		hl.requireValid(identity.userId === userId && head[0] === 'heartlink-directory-v1' && kt.signedHead === dir.signedHead &&
			hl.hybridVerify(origin, 'kt-sth', head, signature, key) && head[1] === size && hl.sameCbor(leaf, row) &&
			hl.verifyInclusionProof(origin, 'kt-log', row, index, size, path, head[2]) &&
			hl.verifySmtProof(origin, 'kt-account', smtKey, value, unpack(kt.accountProof) as hl.SmtProof, head[3]) &&
			hl.sameCbor(row.slice(1, 4), [hl.fromBase64Url(identity.opaqueAccountId), identity.identityGen, identity.directoryRev]) &&
			hl.sameCbor(row[5], hl.sha384(hl.domainEncode(origin, 'directory-value', [value]))) && hl.sameCbor(row[6], hl.hashStructure(sig)) &&
			hl.hybridVerify(origin, 'kt-event', [head[0], ...row.slice(0, 6)], sig, row[0] === 'reset' ? key : ik) &&
			hl.sameCbor(ik, pair(identity.ik)) && hl.sameCbor(value.slice(0, 7), [identity.directoryRev, identity.identityGen, hl.hashStructure(ik),
				identity.inboxGen, hl.hashStructure(bundle), identity.securityRev, hl.T(origin, 'device', deviceRows(dir))]) &&
			hl.sameCbor(bundle.slice(0, 3), [userId, identity.identityGen, identity.inboxGen]) && hl.hybridVerify(origin, 'inbox', bundle.slice(0, 7), bundle[7] as hl.HybridPair, ik));
		if (prior && prior.size !== size) {
			const [tag, before, after, path] = unpack(kt.consistencyProof) as readonly [string, number, number, Uint8Array[]];
			hl.requireValid(tag === 'kt-log' && before === prior.size && after === size && hl.verifyConsistencyProof(before, after, prior.root, head[2], path), 'IDENTITY_CHANGED');
		}
		await this.account.store.transaction('readwrite', async tx => {
			const current = await tx.get<{ size: number; root: Uint8Array }>(headId);
			if (current && current.size === size) hl.requireValid(hl.sameCbor(current.root, head[2]), 'IDENTITY_CHANGED');
			else {
				hl.requireValid(!current || prior && current.size === prior.size && hl.sameCbor(current.root, prior.root), 'STALE_EPOCH');
				tx.put(headId, { size, root: head[2] });
			}
		});
		await this.pin('delivery', dir.siteKeys.delivery, this.pins.deliveryKey);
		if (dir.siteKeys.moderation) await this.pin('moderation', dir.siteKeys.moderation, this.pins.moderation);
		return dir;
	}

	async ownGrants(dir: Directory) {
		const { origin, userId } = this.account;
		hl.requireValid(dir.identity.userId === userId);
		const grants = await this.api<entities.HeartlinkAgentsListResponse>('heartlink/agents/list', {}, this.signal);
		const active = grants.filter(g => !g.revoked && g.identityGen === dir.identity.identityGen);
		const [, value] = eventOf(dir.kt.event);
		hl.requireValid(hl.sameCbor(grantRoots(origin, userId, active, pair(dir.identity.ik)), value.slice(7)), 'HEARTLINK_CONFLICT');
		return active;
	}

	async contactId(peerId: string) {
		const [root] = await this.account.keys();
		return 'contact:' + hl.toBase64Url(hl.hkdfSha256(root[1], this.account.origin, 'contact', [this.account.userId, peerId]));
	}

	async contacts(peerId: string) {
		const [own, peer] = await Promise.all([this.get(this.account.userId), this.get(peerId)]);
		const [root] = await this.account.keys();
		const tuple = ({ identity }: Directory): hl.Contact => [identity.userId, identity.identityGen, pair(identity.ik)];
		const self = tuple(own);
		const other = tuple(peer);
		hl.requireValid(hl.sameCbor(self.slice(1), [root[0], root[2]]), 'IDENTITY_CHANGED');
		const digest = hl.hashStructure(other[2]);
		const raw = await this.account.store.loadSecret(await this.contactId(peerId));
		const record = raw && hl.decodeCbor(raw) as readonly hl.Cbor[] | undefined;
		const status = !record ? 'pending' : hl.sameCbor(record.slice(0, 3), [peerId, other[1], digest]) ? 'verified' : 'identity_changed';
		const qrBytes = hl.encodeContactQrPayload(this.account.origin, self, other);
		const bits = Array.from(hl.computeCompareDigest(this.account.origin, self, other), b => b.toString(2).padStart(8, '0')).join('');
		const bilateralCode = bits.match(/.{5}/g)!.map(b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(b, 2)]).join('');
		return { self, other, digest, info: { status, myPublicCode: hl.formatPublicContactCode(this.account.origin, self), bilateralCode, qrBytes,
			peerId, identityGen: peer.identity.identityGen, verifiedHead: peer.signedHead } } as const;
	}

	async verifyQr(peerId: string, qr: Uint8Array) {
		const { self, other, digest, info } = await this.contacts(peerId);
		hl.decodeAndVerifyContactQrPayload(qr, this.account.origin, self, other);
		hl.requireValid(this.account.store.storageMode === 'indexeddb', 'STORAGE_UNAVAILABLE');
		await this.account.store.saveSecret(await this.contactId(peerId), hl.encodeCbor([peerId, other[1], digest, 'qr', Date.now(), info.verifiedHead]));
		return { ...info, status: 'verified' as const };
	}
}
