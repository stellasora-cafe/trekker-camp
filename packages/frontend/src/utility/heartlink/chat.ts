/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { pack, unpack } from './account-keys.js';
import { copyDriveAttachment, uploadAttachment } from './attachments-client.js';
import { readStamped } from './conversations.js';
import { deviceRows, eventOf, pair } from './directory.js';
import { roomOperations } from './rooms.js';
import { errorCode } from './transport.js';
import type { EncryptedStream } from './attachments-client.js';
import type { Conversations, Recipient, SendInput, SendReceipt } from './conversations.js';
import type { Directory, DirectoryClient } from './directory.js';
import type { LocalSearchIndex } from './search-index.js';
import type { entities } from 'misskey-js';

export interface ChatTarget { userId?: string; roomId?: string }
export interface ChatInput { text?: string; localFile?: File | null; driveFileId?: string | null }
export interface RawMessage {
	id: string; encryptionVersion?: number; wire?: string | null; stampBody?: string | null; serverStamp?: string | null;
	convId?: string | null; convSeq?: string | null; fromUserId?: string | null; toRoomId?: string | null; toUserId?: string | null;
	kind?: string | null; targetId?: string | null;
}
export interface RoomUpdate { name: string; description: string; historyVisibleToNewMembers: boolean }
export interface RoomCreateInput { name: string; description?: string; historyVisibleToNewMembers?: boolean }
export type RoomMetadata = Pick<entities.ChatRoom, 'id' | 'ownerId' | 'protocolVersion' | 'metaRev' | 'metadataCiphertext' | 'metadataRecord' | 'name' | 'description'>;
type EpochPage = entities.HeartlinkEpochsGetResponse;
type Epoch = EpochPage['items'][number];
type Envelope = entities.HeartlinkEnvelopesListResponse['items'][number];
export const envelopeBytes = (e: Envelope) => pack([hl.fromBase64Url(e.kemCt), unpack(e.sealedKey)]);

function deviceKey(origin: string, dir: Directory, deviceId: string, requireActive = true) {
	const device = dir.devices.find(d => d.deviceId === deviceId && (!requireActive || !d.revokedAt));
	hl.requireValid(device);
	return certifiedKey(origin, dir.identity.userId, dir.identity.identityGen, pair(dir.identity.ik), deviceId, device.ownerCert);
}

function certifiedKey(origin: string, userId: string, gen: number, ik: hl.HybridPair, deviceId: string, ownerCert: string) {
	const [cert, sig] = unpack(ownerCert) as readonly [readonly hl.Cbor[], hl.HybridPair];
	hl.requireValid(cert[0] === userId && cert[1] === gen && cert[2] === deviceId && cert[3] === 'full' &&
		hl.hybridVerify(origin, 'device', cert, sig, ik));
	return cert[4] as hl.HybridPair;
}

// Only immutable, verified history belongs here. Current membership, permissions and
// directory lookups for new sends must still come from the server.
export class VerifiedHistory {
	readonly epochs = new Map<string, Epoch>();
	readonly previousIdentity = new Set<string>();
	readonly directories = new Map<string, Directory>();
	readonly signers = new Map<string, {
		key: hl.HybridPair; chain: hl.Cbor[]; event: hl.Cbor; securityRev: number; gen: number;
		ik: hl.HybridPair; cert: hl.Cbor; start: number; end: number;
	}>();

	clear() {
		this.epochs.clear();
		this.previousIdentity.clear();
		this.directories.clear();
		this.signers.clear();
	}
}

export class ChatClient {
	constructor(readonly directory: DirectoryClient, readonly conversations: Conversations, private search: LocalSearchIndex, private history: VerifiedHistory) {}

	private convId(target: ChatTarget) {
		const { origin, userId } = this.directory.account;
		hl.requireValid(Boolean(target.userId) !== Boolean(target.roomId));
		return hl.toBase64Url(target.roomId ? hl.computeRoomConvId(origin, target.roomId) : hl.computeDmConvId(origin, userId, target.userId!));
	}

	private async signerDirectory(userId: string, deviceId: string, rev: number, convId: string) {
		const { account } = this.directory;
		const peerConv = userId !== account.userId && convId === hl.toBase64Url(hl.computeDmConvId(account.origin, account.userId, userId)) ? convId : undefined;
		const directoryKey = JSON.stringify([convId, userId, deviceId]);
		let dir = this.history.directories.get(directoryKey);
		let history = dir?.history.find(r => eventOf(r.event)[1][0] === rev);
		if (!dir || !history) {
			dir = await this.directory.get(userId, peerConv, Math.max(0, rev - 12), deviceId);
			history = dir.history.find(r => eventOf(r.event)[1][0] === rev);
			if (this.history.directories.size >= 4) this.history.directories.delete(this.history.directories.keys().next().value!);
			this.history.directories.set(directoryKey, dir);
		}
		hl.requireValid(history);
		const [row, value, ik, signature] = eventOf(history.event);
		const [encodedIk, inbox, rows] = unpack(history.snapshot) as readonly [string, string, readonly (readonly hl.Cbor[])[]];
		hl.requireValid(hl.sameCbor(row.slice(1, 4), [hl.fromBase64Url(dir.identity.opaqueAccountId), value[1], rev]) &&
			hl.sameCbor(row[6], hl.hashStructure(signature)) && hl.sameCbor(ik, pair(encodedIk)) && hl.sameCbor(value[2], hl.hashStructure(ik)) && hl.sameCbor(value[4], hl.hashStructure(unpack(inbox))) &&
			hl.sameCbor(value[6], hl.T(account.origin, 'device', rows)) && hl.sameCbor(row[5], hl.sha384(hl.domainEncode(account.origin, 'directory-value', [value]))) &&
			hl.hybridVerify(account.origin, 'kt-event', ['heartlink-directory-v1', ...row.slice(0, 6)], signature, row[0] === 'reset' ? pair(dir.siteKeys.directory) : ik));
		return { dir, history, value, ik, inbox, rows };
	}

	private async signer(userId: string, deviceId: string, timestamp: number, rev: number, convId: string) {
		const cacheKey = JSON.stringify([convId, userId, deviceId, rev]);
		const cached = this.history.signers.get(cacheKey);
		if (cached) {
			hl.requireValid(cached.start <= timestamp && timestamp < cached.end);
			return cached;
		}
		const { account } = this.directory;
		const { dir, history, value, ik, inbox, rows } = await this.signerDirectory(userId, deviceId, rev, convId);
		const device = dir.devices.find(d => d.deviceId === deviceId);
		const deviceCert = device?.ownerCert ?? dir.previousSignerCert;
		const certBytes = deviceCert ?? dir.kt.certificates.find(c => (unpack(c.cert) as readonly [readonly hl.Cbor[]])[0][5] === deviceId)?.cert;
		hl.requireValid(certBytes);
		const cert = unpack(certBytes);
		const [body, sig] = cert as readonly [readonly hl.Cbor[], hl.HybridPair];
		if (deviceCert) {
			hl.requireValid(rows.some(r => hl.sameCbor(r, [deviceId, hl.hashStructure(cert), 'active'])) &&
				body[0] === userId && body[1] === value[1] && body[2] === deviceId && body[3] === 'full' && Number(body[6]) <= timestamp && timestamp < Number(body[7]) &&
				hl.hybridVerify(account.origin, 'device', body, sig, ik));
		} else {
			hl.requireValid(body[1] === account.origin && body[2] === userId && body[3] === value[1] && body[5] === deviceId && body[9] === 'read_write' &&
				Number(body[13]) <= timestamp && timestamp < Number(body[14]) && hl.hybridVerify(account.origin, 'delegation', body, sig, ik));
		}
		const signer = { key: body[deviceCert ? 4 : 6] as hl.HybridPair, chain: [ik, unpack(inbox), cert], event: unpack(history.event), securityRev: value[5], gen: value[1], ik, cert,
			start: Number(body[deviceCert ? 6 : 13]), end: Number(body[deviceCert ? 7 : 14]) };
		if (this.history.signers.size >= 64) this.history.signers.delete(this.history.signers.keys().next().value!);
		this.history.signers.set(cacheKey, signer);
		return signer;
	}

	private async verifyRecipient(hash: string, generation: number) {
		const [root] = await this.directory.account.keys();
		if (generation < root[0]) {
			if (this.history.previousIdentity.size >= 16) this.history.previousIdentity.delete(this.history.previousIdentity.values().next().value!);
			this.history.previousIdentity.add(hash);
			throw new Error('PREVIOUS_IDENTITY');
		}
		hl.requireValid(generation === root[0]);
	}

	private async acceptHistory(e: Epoch, item: Envelope, site: hl.HybridPair) {
		const { account, api, signal } = this.directory;
		const [fields, signerId] = unpack(item.grantSig) as readonly [readonly [string, number, string, Uint8Array, number, number, Uint8Array], string, hl.HybridPair];
		const [roomId, policyRev, grantee, joinReceiptHash, first, last] = fields;
		hl.requireValid(grantee === account.userId && signerId === item.issuerDeviceId && first === e.epoch && last === first && this.convId({ roomId }) === e.convId);
		let cursor = '';
		for (;;) {
			const page = await api<EpochPage>('heartlink/epochs/get', { convId: e.convId, fromEpoch: e.epoch + 1, limit: 100, ...(cursor ? { cursor } : {}) }, signal);
			for (const join of page.items) {
				if (!join.stampBody || !join.serverStamp) continue;
				const stamp = unpack(join.stampBody) as hl.StampBody;
				const signature = pair(join.serverStamp);
				if (!hl.sameCbor(joinReceiptHash, hl.hashStructure([stamp, signature]))) continue;
				const commit = unpack(join.manifest) as hl.EpochCommit;
				const authorization = (unpack(join.membershipAuth) as readonly hl.Cbor[])[3] as readonly [readonly [readonly hl.Cbor[]], hl.Cbor];
				hl.requireValid(stamp[0] === account.origin && stamp[4] === 'epoch' && stamp[6] === grantee && hl.toBase64Url(stamp[1]) === e.convId &&
					hl.hybridVerify(account.origin, 'delivery', stamp, signature, site) && hl.sameCbor(stamp[11], hl.hashStructure(commit)) &&
					commit[0][4] === 'join' && commit[0][1] === join.epoch && hl.sameCbor(commit[1], hl.hashStructure(authorization)) && authorization[0][0][6] === policyRev);
				const invitation = authorization[0][0];
				hl.requireValid(invitation[0] === roomId && invitation[2] === grantee && typeof invitation[3] === 'number');
				await this.verifyRecipient(e.commitHash, invitation[3]);
				for (const [userId] of (unpack(e.manifest) as hl.EpochCommit)[0][5]) {
					const dir = await this.directory.get(userId, undefined, undefined, signerId);
					const issuer = dir.devices.find(d => d.deviceId === signerId);
					if (!issuer && !dir.previousSignerCert) continue;
					const revision = stamp[13].find(([id]) => id === userId);
					// A retired issuer must have been authorized at the signed join. More recent
					// devices can issue a fresh grant when the owner next opens the room.
					const key = issuer && !issuer.revokedAt ? deviceKey(account.origin, dir, signerId) :
						revision && (await this.signer(userId, signerId, Number(stamp[8]), Number(revision[1]), e.convId)).key;
					hl.requireValid(key);
					return this.conversations.acceptHistory({ roomId, policyRev, historyVisibleToNewMembers: true, joinReceiptHash, joinEpoch: join.epoch },
						{ record: item.grantSig, envelope: envelopeBytes(item), keyGen: item.keyGen }, e.manifest, e.commitHash, key);
				}
			}
			if (!page.hasMore) throw new Error('VERIFICATION_FAILED');
			hl.requireValid(page.cursor && page.cursor !== cursor);
			cursor = page.cursor;
		}
	}

	async epochAt(convId: string, epoch: number, hash: string, known?: Epoch) {
		const { api, signal, account } = this.directory;
		hl.requireValid(!this.history.previousIdentity.has(hash), 'PREVIOUS_IDENTITY');
		const cached = this.history.epochs.get(hash);
		if (cached) {
			hl.requireValid(cached.convId === convId && cached.epoch === epoch);
			return cached;
		}
		const e = known ?? (await api<EpochPage>('heartlink/epochs/get', { convId, fromEpoch: epoch, limit: 1 }, signal)).items[0];
		hl.requireValid(e && e.epoch === epoch && e.convId === convId && e.commitHash === hash && e.stampBody && e.serverStamp);
		const stamp = unpack(e.stampBody) as hl.StampBody;
		const commit = unpack(e.manifest) as hl.EpochCommit;
		hl.requireValid(hl.toBase64Url(hl.hashStructure(commit)) === hash && stamp[0] === account.origin && stamp[4] === 'epoch' &&
			hl.sameCbor(stamp[1], commit[0][0]) && hl.toBase64Url(stamp[1]) === convId && commit[0][1] === epoch && stamp[7] === commit[0][9] &&
			hl.toBase64Url(stamp[11]) === hash && hl.hybridVerify(account.origin, 'delivery', stamp, pair(e.serverStamp), await this.directory.siteKey('delivery')));
		if (!await account.store.loadSecret('epoch:' + hash)) {
			const env = await api<entities.HeartlinkEnvelopesListResponse>('heartlink/envelopes/list', { convId, fromEpoch: epoch, limit: 1 }, signal);
			const item = env.items.find(v => v.epoch === epoch && v.recipientId === account.userId && v.recipientKind === 'account');
			if (item?.purpose === 'history') {
				await this.acceptHistory(e, item, await this.directory.siteKey('delivery'));
			} else {
				const [members, rows] = unpack(e.membershipAuth) as readonly [readonly (readonly [string, number])[], readonly (readonly hl.Cbor[])[]];
				const member = members.find(([id]) => id === account.userId);
				if (member) await this.verifyRecipient(hash, member[1]);
				hl.requireValid(item);
				const rev = stamp[13].find(([id]) => id === stamp[6]);
				hl.requireValid(rev && stamp[7]);
				const signer = await this.signer(stamp[6], stamp[7], Number(stamp[8]), Number(rev[1]), convId);
				await this.conversations.accept(e.manifest, rows, envelopeBytes(item), signer.key);
			}
		}
		if (this.history.epochs.size >= 16) this.history.epochs.delete(this.history.epochs.keys().next().value!);
		this.history.epochs.set(hash, e);
		return e;
	}

	private inboxKey(dir: Directory) {
		const bundle = unpack(dir.identity.inboxBundle) as readonly hl.Cbor[];
		if (!dir.activeInboxBundle && Number(bundle[5]) <= Date.now()) {
			throw new Error(dir.identity.userId === this.directory.account.userId ? 'INBOX_EXPIRED' : 'PEER_INBOX_EXPIRED');
		}
		hl.requireValid(dir.activeInboxBundle === dir.identity.inboxBundle && Number(bundle[4]) <= Date.now() && Date.now() < Number(bundle[5]), 'REKEY_REQUIRED');
		return bundle[3] as Uint8Array;
	}

	private async dmCommit(peer: string, convId: string, head?: EpochPage) {
		const { account } = this.directory;
		const { userId, origin } = account;
		const dirs = await Promise.all([this.directory.get(userId), this.directory.get(peer, convId)]);
		const [root] = await account.keys();
		hl.requireValid(dirs[0].identity.ik === pack(root[2]) && dirs[0].identity.identityGen === root[0], 'IDENTITY_CHANGED');
		this.inboxKey(dirs[0]);
		dirs.sort((a, b) => hl.compareBytes(hl.encodeCbor(a.identity.userId), hl.encodeCbor(b.identity.userId)));
		const directoryRev = dirs.map(({ identity: i }) => [i.userId, i.directoryRev] as const);
		const rosterHash = hl.computeRosterHash(origin, dirs.map(({ identity: i }) => [i.userId, i.identityGen, 'dm', 1]));
		const recipients: Recipient[] = [];
		const accounts = dirs.map(d => {
			const i = d.identity;
			const key = this.inboxKey(d);
			recipients.push({ kind: 'account', id: i.userId, gen: i.inboxGen, publicKey: key });
			return [i.userId, i.identityGen, i.inboxGen, hl.sha384(key), i.securityRev, hl.T(origin, 'device', deviceRows(d))];
		});
		const grants: hl.Cbor[][] = [];

		function addGrant(d: Directory, encoded: string) {
			const [body, signature] = unpack(encoded) as readonly [readonly hl.Cbor[], hl.HybridPair];
			hl.requireValid(body[1] === origin && body[2] === d.identity.userId && body[3] === d.identity.identityGen &&
				hl.hybridVerify(origin, 'delegation', body, signature, pair(d.identity.ik)));
			if (Number(body[14]) <= Date.now()) return;
			grants.push([body[2], body[4], body[5], hl.hashStructure(unpack(encoded))]);
			recipients.push({ kind: 'agent', id: String(body[4]), gen: Number(body[3]), publicKey: body[7] as Uint8Array });
		}

		for (const d of dirs) {
			if (d.identity.userId === peer) {
				const [, value] = eventOf(d.kt.event);
				const specific = d.kt.specificGrants.map(r => unpack(r) as hl.Cbor[]);
				const all = d.kt.allDmsGrants.map(r => unpack(r) as hl.Cbor[]);
				const key = hl.smtKey(origin, 'kt-conv', hl.fromBase64Url(convId));
				hl.requireValid(d.kt.convProof && hl.sameCbor(value[7], hl.T(origin, 'grant-access', all)) &&
					hl.verifySmtProof(origin, 'kt-conv', key, specific.length ? [hl.T(origin, 'grant-access', specific)] : null, unpack(d.kt.convProof) as hl.SmtProof, value[8]));
				for (const row of [...all, ...specific]) {
					const cert = d.kt.certificates.find(c => c.delegationId === row[1]);
					hl.requireValid(cert && hl.sameCbor(row[3], hl.hashStructure(unpack(cert.cert))));
					addGrant(d, cert.cert);
				}
			} else {
				const agents = await this.directory.ownGrants(d);
				for (const g of agents) {
					if (g.revoked || g.identityGen !== d.identity.identityGen || g.securityRev !== d.identity.securityRev) continue;
					const scope = g.scopeValues as (string | [string, string])[];
					if (g.scopeKind === 'all_dms' || scope.some(v => Array.isArray(v) ? v[0] === peer : v === convId)) addGrant(d, g.cert);
				}
			}
		}
		const parent = head ? hl.fromBase64Url(head.headHash) : new Uint8Array(48);
		const epoch = await this.conversations.create({ convId: hl.fromBase64Url(convId), epoch: (head?.currentEpoch ?? 0) + 1, parent, rosterRev: 1,
			reason: head ? 'rekey' : 'genesis', directoryRev, rosterHash, accessHash: hl.computeAccessHash(origin, rosterHash, directoryRev, accounts, grants, false, 1),
			operationProofHash: new Uint8Array(48), recipients });
		return { epochHash: epoch.epochHash, initialCommit: { commit: epoch.commit, envelopes: epoch.envelopes, opId: crypto.randomUUID(),
			expectedParent: hl.toBase64Url(parent), expectedAccessRev: head?.accessRev ?? 0 } };
	}

	private async *sync(convId: string) {
		const { api, signal } = this.directory;
		let cursor = '';
		for (;;) {
			const page = await api<entities.HeartlinkSyncResponse>('heartlink/sync', { convId, limit: 100, ...(cursor ? { cursor } : {}) }, signal);
			yield* page.items;
			if (!page.hasMore) return;
			hl.requireValid(page.cursor && page.cursor !== cursor);
			cursor = page.cursor;
		}
	}

	// Fetch only encrypted records. A retry starts at the last fully indexed page,
	// so a missing history grant or transient failure cannot leave a permanent gap.
	async syncSearchPage(convId: string | null, cursor?: string, persist = true) {
		const { api, signal } = this.directory;
		const scope = convId ?? '*';
		const progress = await this.search.progress(scope);
		const after = cursor ?? progress.cursor;
		const load = (from?: string) => api<entities.HeartlinkSyncResponse>('heartlink/sync', {
			...(convId ? { convId } : {}), ...(from ? { cursor: from } : {}), limit: 24,
		}, signal);
		const page = await load(after).catch(error => {
			if (!cursor && after && errorCode(error, 'NETWORK_ERROR') === 'INVALID_HEARTLINK_REQUEST') return load();
			throw error;
		});
		hl.requireValid(page.cursor && (!page.hasMore || page.cursor !== after));
		let incomplete = false;
		for (const slot of page.items) {
			signal.throwIfAborted();
			if (slot.type !== 'message' && slot.kind !== 'delete') continue;
			hl.requireValid(slot.convId && (!convId || slot.convId === convId) && slot.messageId);
			if (slot.type === 'message' && await this.search.has(slot.convId, slot.messageId)) continue;
			const result = await this.decryptChatMessage({ ...slot, id: slot.messageId, encryptionVersion: 1 }, true);
			if (!result.verified && result.error !== 'PREVIOUS_IDENTITY') incomplete = true;
		}
		signal.throwIfAborted();
		if (persist && !incomplete && page.items.length) {
			await this.search.setProgress(scope, { ...progress, cursor: page.cursor, isIndexingOlder: page.hasMore,
				indexedThroughSeq: convId ? page.items.at(-1)!.convSeq : null });
		}
		return { next: page.hasMore ? page.cursor : null, incomplete };
	}

	private async roomRekey(roomId: string, convId: string, head: EpochPage) {
		const { api, account, signal } = this.directory;
		const { origin } = account;
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		hl.requireValid(room.id === roomId && room.protocolVersion === 1 && room.rosterRev && typeof room.historyVisibleToNewMembers === 'boolean' && room.currentEpoch === head.currentEpoch);
		const page = head.rekey ? head : await api<EpochPage>('heartlink/epochs/get', { convId, fromEpoch: head.currentEpoch, limit: 1 }, signal);
		const current = page.items[0];
		hl.requireValid(page.rekey && page.headHash === head.headHash && page.accessRev === head.accessRev && current?.commitHash === head.headHash, 'STALE_EPOCH');
		hl.requireValid(current.stampBody && current.serverStamp);
		const site = await this.directory.siteKey('delivery');
		const stamp = unpack(current.stampBody) as hl.StampBody;
		const commit = unpack(current.manifest) as hl.EpochCommit;
		const parent = current.commitHash;
		const [previousAccounts] = unpack(current.membershipAuth) as readonly [readonly (readonly [string, number])[]];
		const floors = new Map(page.rekey.floors.map(m => [m.userId, m.historyFloor]));
		const roster = hl.computeRosterHash(origin, previousAccounts.map(([id, gen]) => [id, gen, id === room.ownerId ? 'owner' : 'member', floors.get(id)!]));
		hl.requireValid(floors.size === previousAccounts.length && previousAccounts.every(([id]) => floors.has(id)) && hl.sameCbor(roster, commit[0][6]) &&
			stamp[0] === origin && stamp[4] === 'epoch' && hl.toBase64Url(stamp[1]) === convId && hl.toBase64Url(stamp[11]) === parent &&
			hl.sameCbor(stamp[11], hl.hashStructure(commit)) && hl.hybridVerify(origin, 'delivery', stamp, pair(current.serverStamp), site));
		const barriers: hl.Cbor[] = [];
		let seq = BigInt(stamp[3]);
		for (const removal of page.rekey.removals) {
			const body = unpack(removal.stampBody) as hl.StampBody;
			const record = unpack(removal.record) as readonly [readonly hl.Cbor[], string, hl.HybridPair];
			hl.requireValid(body[0] === origin && (body[4] === 'room-leave' || body[4] === 'room-kick') && BigInt(body[3]) > seq &&
				hl.toBase64Url(body[1]) === convId && hl.toBase64Url(body[12]) === parent && hl.sameCbor(body[11], hl.hashStructure(record)) &&
				record[0][0] === roomId && hl.hybridVerify(origin, 'delivery', body, pair(removal.serverStamp), site));
			seq = BigInt(body[3]);
			hl.requireValid(floors.delete(String(record[0][1])));
			barriers.push(record);
		}
		const ids = [...floors.keys()].sort((a, b) => hl.compareBytes(hl.encodeCbor(a), hl.encodeCbor(b)));
		hl.requireValid(ids.includes(account.userId));
		const dirs = await Promise.all(ids.map(id => this.directory.get(id)));
		const rosterHash = hl.computeRosterHash(origin, dirs.map(({ identity: i }) => [i.userId, i.identityGen, i.userId === room.ownerId ? 'owner' : 'member', floors.get(i.userId)!]));
		const directoryRev = dirs.map(({ identity: i }) => [i.userId, i.directoryRev] as const);
		const recipients: Recipient[] = [];
		const accounts = dirs.map(d => {
			const i = d.identity;
			const key = this.inboxKey(d);
			recipients.push({ kind: 'account', id: i.userId, gen: i.inboxGen, publicKey: key });
			return [i.userId, i.identityGen, i.inboxGen, hl.sha384(key), i.securityRev, hl.T(origin, 'device', deviceRows(d))];
		});
		const created = await this.conversations.create({ convId: hl.fromBase64Url(convId), epoch: head.currentEpoch + 1, parent: hl.fromBase64Url(parent),
			rosterRev: room.rosterRev, reason: 'rekey', directoryRev, rosterHash, accessHash: hl.computeAccessHash(origin, rosterHash, directoryRev, accounts, [], room.historyVisibleToNewMembers, 1),
			operationProofHash: hl.hashStructure(barriers), recipients });
		const e = await api<Epoch>('heartlink/epochs/commit', { roomId, expectedParent: parent, expectedAccessRev: head.accessRev, opId: crypto.randomUUID(),
			commit: created.commit, envelopes: created.envelopes }, signal);
		hl.requireValid(e.convId === convId && e.commitHash === created.epochHash);
		return { convId, epochHash: created.epochHash, initialCommit: undefined };
	}

	private async current(target: ChatTarget, standalone: boolean) {
		const { api, signal } = this.directory;
		const convId = this.convId(target);
		let head: EpochPage | undefined;
		try {
			head = await api<EpochPage>('heartlink/epochs/get', { convId, limit: 1 }, signal);
		} catch (error) {
			if (!target.userId || (error as Error).message !== 'HEARTLINK_ACCESS_DENIED') throw error;
		}
		if (head && !head.pendingRekey) {
			await this.epochAt(convId, head.currentEpoch, head.headHash, head.items.find(e => e.epoch === head.currentEpoch));
			return { convId, epochHash: head.headHash, initialCommit: undefined };
		}
		if (target.roomId && head) return this.roomRekey(target.roomId, convId, head);
		hl.requireValid(target.userId, 'REKEY_REQUIRED');
		const created = await this.dmCommit(target.userId, convId, head);
		if (!standalone && !head) return { ...created, convId };
		const epoch = await api<Epoch>('heartlink/epochs/commit', { toUserId: target.userId, ...created.initialCommit }, signal);
		hl.requireValid(epoch.commitHash === created.epochHash && epoch.convId === convId);
		return { convId, epochHash: created.epochHash, initialCommit: undefined };
	}

	private async reactionFor(convId: string, messageId: string, emoji: string) {
		const { userId } = this.directory.account;
		const matches = new Set<string>();
		for await (const slot of this.sync(convId)) {
			if ((slot.kind !== 'react' && slot.kind !== 'unreact') || !slot.messageId || !slot.wire) continue;
			const candidate = unpack(slot.wire) as hl.MessageWire;
			if (candidate[0][6] !== messageId || candidate[0][7] !== userId) continue;
			const { message, wire, signer, siteKey } = await this.material({ ...slot, id: slot.messageId, encryptionVersion: 1 });
			const { body } = await this.conversations.decrypt(message, signer.key, siteKey);
			if (wire[0][5] === 'unreact') matches.delete(wire[0][13]!);
			if (wire[0][5] === 'react' && body[2] === emoji) matches.add(slot.messageId);
		}
		const [id] = matches;
		hl.requireValid(id, 'INVALID_HEARTLINK_REQUEST');
		return id;
	}

	private async recoverChain(convId: string, epochHash: string, deviceId: string) {
		// An earlier tab may have closed after delivery but before persisting the receipt.
		let latest: RawMessage | undefined;
		for await (const slot of this.sync(convId)) {
			if (!slot.wire || !slot.messageId) continue;
			const [header] = unpack(slot.wire) as hl.MessageWire;
			if (header[7] !== this.directory.account.userId || header[8] !== deviceId || hl.toBase64Url(header[4]) !== epochHash) continue;
			if (!latest || BigInt(slot.convSeq) > BigInt(latest.convSeq!)) latest = { ...slot, id: slot.messageId, encryptionVersion: 1 };
		}
		if (!latest) return false;
		const { message, signer, siteKey, wire, stamp } = await this.material(latest);
		await this.conversations.decrypt(message, signer.key, siteKey);
		return this.conversations.recordDelivery(wire, String(stamp[0][3]));
	}

	private async send(target: ChatTarget, input: ChatInput, kind: hl.MessageKind, messageId?: string, emoji?: string) {
		const [, , deviceId] = await this.directory.account.keys();
		const key = 'chat:' + this.convId(target) + ':' + deviceId;
		const send = (requestId: string) => this.sendLocked(requestId, deviceId, target, input, kind, messageId, emoji);
		if (!navigator.locks) return send(crypto.randomUUID());
		return navigator.locks.request(key, { signal: this.directory.signal }, () => send(key));
	}

	private async sendLocked(requestId: string, deviceId: string, target: ChatTarget, input: ChatInput, kind: hl.MessageKind, messageId?: string, emoji?: string) {
		const { account, api, signal } = this.directory;
		const { origin, store } = account;
		hl.requireValid(!(input.localFile && input.driveFileId));
		const latest = async () => {
			if (target.userId && await store.loadSecret(await this.directory.contactId(target.userId))) hl.requireValid((await this.directory.contacts(target.userId)).info.status === 'verified', 'IDENTITY_CHANGED');
			return this.current(target, Boolean(input.localFile || input.driveFileId || kind !== 'message'));
		};
		let head = await latest().catch(error => {
			if (errorCode(error, 'VERIFICATION_FAILED') === 'STALE_EPOCH') return latest();
			throw error;
		});
		const { convId } = head;
		const uploaded = input.localFile ? await uploadAttachment(origin, api, convId, input.localFile, signal) :
			input.driveFileId ? await copyDriveAttachment(origin, api, convId, input.driveFileId, signal) : null;
		const streams = uploaded ? [uploaded.original, ...(uploaded.thumbnail ? [uploaded.thumbnail] : [])] : [];
		const name = input.localFile?.name ?? (uploaded && 'name' in uploaded && typeof uploaded.name === 'string' ? uploaded.name : null);
		const body: hl.MessageBody = [[input.text ?? null, null], streams.map(s => [s.manifest, s.fileHash, [name, uploaded?.blurHash ?? null]]), emoji ?? null];
		const reactionKey = 'reaction:' + pack(hl.hashStructure([convId, messageId ?? null, emoji ?? null]));
		const reaction = kind === 'unreact' ? await store.loadSecret(reactionKey) : null;
		const reactionEventId = kind !== 'unreact' ? undefined : reaction ? String(hl.decodeCbor(reaction)) : await this.reactionFor(convId, messageId!, emoji!);
		const intent = pack(hl.hashStructure([convId, kind, messageId ?? null, emoji ?? null, input.text ?? null,
			input.driveFileId ?? null, name, uploaded?.original.fileHash ?? null]));
		const siteKey = await this.directory.siteKey('delivery');
		const submit = () => this.conversations.submitFrozen(api, signal, requestId, siteKey);
		let result: SendReceipt;
		for (let attempt = 0; ; attempt++) {
			const params: SendInput = { epochHash: head.epochHash, kind, targetId: messageId, body, capabilities: streams.map(s => s.capability), reactionEventId };
			await this.conversations.prepareSend(requestId, target.userId ? { toUserId: target.userId } : { toRoomId: target.roomId! }, params, head.initialCommit, intent);
			try {
				result = await submit().catch(error => {
					if (errorCode(error, 'VERIFICATION_FAILED') === 'NETWORK_ERROR' && !signal.aborted) return submit();
					throw error;
				});
				break;
			} catch (error) {
				const code = errorCode(error, 'VERIFICATION_FAILED');
				if (signal.aborted || !['STALE_EPOCH', 'REKEY_REQUIRED', 'HEARTLINK_CONFLICT'].includes(code)) throw error;
				await this.conversations.discard(requestId);
				if (attempt > 0 || (code === 'HEARTLINK_CONFLICT' && !await this.recoverChain(convId, head.epochHash, deviceId))) throw error;
				head = await latest();
			}
		}
		if (kind === 'delete') await this.search.tombstone(convId, messageId!);
		return result;
	}

	async sendDmRequest(toUserId: string, text?: string, fileId?: string) {
		const { api, account, signal } = this.directory;
		const { origin, userId } = account;
		hl.requireValid((await account.localState()).hasIdentity, 'ACCOUNT_LOCKED');
		const [, , deviceId, , secret] = await account.keys();
		const clientMsgId = hl.toBase64Url(hl.randomBytes(16));
		const body = text?.trim() ? text : null;
		hl.requireValid(body || fileId, 'INVALID_HEARTLINK_REQUEST');
		const signature = pack(hl.hybridSign(origin, 'dm-request', [userId, toUserId, deviceId, clientMsgId, body, fileId ?? null], secret));
		const request = { toUserId, deviceId, clientMsgId, signature, text: body ?? undefined, fileId };
		const send = () => api<entities.HeartlinkDmRequestResponse>('heartlink/dm/request', request, signal);
		try {
			return await send();
		} catch (error) {
			if (errorCode(error, 'INVALID_HEARTLINK_REQUEST') !== 'NETWORK_ERROR') throw error;
			// A lost acknowledgement must not create a second request.
			return send();
		}
	}

	sendEncryptedMessage(target: ChatTarget, input: ChatInput) {
		hl.requireValid(input.text || input.localFile || input.driveFileId, 'INVALID_HEARTLINK_REQUEST');
		return this.send(target, input, 'message').then(receipt => ({ ...receipt, encryptionVersion: 1 as const }));
	}

	sendEncryptedReaction(target: ChatTarget, messageId: string, kind: 'react' | 'unreact', emoji: string) {
		hl.requireValid(emoji && (kind === 'react' || kind === 'unreact'));
		return this.send(target, {}, kind, messageId, emoji);
	}

	sendEncryptedDelete(target: ChatTarget, messageId: string) {
		return this.send(target, {}, 'delete', messageId);
	}

	async material(raw: RawMessage) {
		const { origin } = this.directory.account;
		hl.requireValid(raw.wire && raw.stampBody && raw.serverStamp && raw.convId && raw.convSeq && raw.encryptionVersion === 1);
		const message = { wire: raw.wire, stampBody: raw.stampBody, serverStamp: raw.serverStamp };
		const { wire, stamp } = readStamped(message);
		const siteKey = await this.directory.siteKey('delivery');
		hl.requireValid(hl.verifyDeliveryStamp(origin, stamp, wire, siteKey) && raw.id === stamp[0][2] && raw.convSeq === String(stamp[0][3]) &&
			raw.convId === hl.toBase64Url(wire[0][2]) && (!raw.fromUserId || raw.fromUserId === wire[0][7]));
		if (raw.toRoomId) hl.requireValid(!raw.toUserId && raw.convId === this.convId({ roomId: raw.toRoomId }));
		if (raw.toUserId) hl.requireValid((wire[0][7] === this.directory.account.userId || raw.toUserId === this.directory.account.userId) &&
			raw.convId === hl.toBase64Url(hl.computeDmConvId(origin, wire[0][7], raw.toUserId)));
		const epoch = await this.epochAt(raw.convId, Number(wire[0][3]), hl.toBase64Url(wire[0][4]));
		const rev = stamp[0][13].find(([id]) => id === wire[0][7]);
		hl.requireValid(rev);
		const signer = await this.signer(wire[0][7], wire[0][8], Number(stamp[0][8]), Number(rev[1]), raw.convId);
		const auth = hl.computeAuthStateHash(origin, wire[0][7], signer.gen, signer.ik, wire[0][8], signer.cert, wire[0][4], hl.fromBase64Url(epoch.accessHash), stamp[0][13], signer.securityRev);
		hl.requireValid(hl.sameCbor(auth, stamp[0][14]));
		return { message, stamp, wire, siteKey, signer, epoch, auth };
	}

	async decryptChatMessage(raw: RawMessage, indexing = false) {
		try {
			const { message, wire, stamp, signer, siteKey } = await this.material(raw);
			const { body, capabilities } = await this.conversations.decrypt(message, signer.key, siteKey);
			const attachments: (EncryptedStream & { name?: string | null })[] = body[1].map(([manifest, fileHash, meta]) => ({ manifest, fileHash,
				capability: capabilities.find(c => hl.sameCbor(c[0], manifest[0]))!, name: Array.isArray(meta) && typeof meta[0] === 'string' ? meta[0] : null }));
			const text = body[0][0];
			try {
				if (wire[0][5] === 'delete' && wire[0][6]) await this.search.tombstone(hl.toBase64Url(wire[0][2]), wire[0][6]);
				if (wire[0][5] === 'message' && text) await this.search.add(hl.toBase64Url(wire[0][2]), { messageId: raw.id, text, seq: String(stamp[0][3]) });
			} catch (error) {
				// Search can retry its own cursor. A local index write failure does not invalidate a verified message.
				if (indexing) throw error;
			}
			return { text, attachments, kind: wire[0][5], targetId: wire[0][6], emoji: body[2], verified: true, error: null };
		} catch (e) {
			return { text: null, attachments: [], kind: null, targetId: null, emoji: null, verified: false, error: errorCode(e, 'VERIFICATION_FAILED') };
		}
	}

	async createRoom(input: RoomCreateInput) {
		const { api, account, signal } = this.directory;
		const { origin, userId } = account;
		const policy = input.historyVisibleToNewMembers ?? true;
		const { roomId, reservation } = await api<entities.HeartlinkRoomsReserveResponse>('heartlink/rooms/reserve', {}, signal);
		const dir = await this.directory.get(userId);
		const [root, , deviceId, , dk] = await account.keys();
		hl.requireValid(dir.identity.ik === pack(root[2]) && dir.identity.identityGen === root[0], 'IDENTITY_CHANGED');
		const inboxKey = this.inboxKey(dir);
		const convId = hl.computeRoomConvId(origin, roomId);
		const ek = hl.randomBytes(32);
		const salt = hl.randomBytes(32);
		const metaBody = [input.name, input.description ?? ''];
		const inner = hl.hybridSign(origin, 'room-meta-content', [roomId, 1, hl.hashStructure(metaBody), salt], dk);
		const metaCtx = [roomId, 1];
		const metaCipher = await hl.seal(hl.hkdfSha256(ek, origin, 'room-meta', metaCtx), origin, metaCtx, hl.encodeCbor([metaBody, salt, inner]));
		const metaFields = [roomId, 1, 1, hl.hashStructure(metaCipher)];
		const metadataRecord = pack([metaFields, deviceId, hl.hybridSign(origin, 'room-meta', metaFields, dk)]);
		const metadataCiphertext = pack(metaCipher);
		const authorization = [roomId, policy, unpack(metadataRecord)];
		const rosterHash = hl.computeRosterHash(origin, [[userId, dir.identity.identityGen, 'owner', 1]]);
		const directoryRev = [[userId, dir.identity.directoryRev] as const];
		const accounts = [[userId, dir.identity.identityGen, dir.identity.inboxGen, hl.sha384(inboxKey), dir.identity.securityRev, hl.T(origin, 'device', deviceRows(dir))]];
		const accessHash = hl.computeAccessHash(origin, rosterHash, directoryRev, accounts, [], policy, 1);
		const parent = new Uint8Array(48);
		const epoch = await this.conversations.create({
			convId, epoch: 1, parent, rosterRev: 1, reason: 'genesis', directoryRev, rosterHash, accessHash,
			operationProofHash: hl.hashStructure(authorization),
			recipients: [{ kind: 'account', id: userId, gen: dir.identity.inboxGen, publicKey: inboxKey }],
			ek,
		});
		return api<entities.ChatRoomsCreateResponse>('chat/rooms/create', {
			roomId,
			reservation,
			historyVisibleToNewMembers: policy,
			metadataCiphertext,
			metadataRecord,
			initialCommit: {
				commit: epoch.commit,
				envelopes: epoch.envelopes,
				opId: crypto.randomUUID(),
				expectedParent: hl.toBase64Url(parent),
				expectedAccessRev: 0,
			},
		}, signal);
	}

	async decryptRoomInfo(roomId: string, snapshot?: RoomMetadata) {
		const { api, signal } = this.directory;
		const room = snapshot ?? await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		hl.requireValid(room.id === roomId);
		return this.readMetadata(room);
	}

	private async readMetadata(room: RoomMetadata) {
		const { account } = this.directory;
		const roomId = room.id;
		if (room.protocolVersion !== 1) return { name: room.name, description: room.description };
		hl.requireValid(room.metadataCiphertext && room.metadataRecord && room.metaRev != null);
		const convId = this.convId({ roomId });
		const [fields, signerDeviceId] = unpack(room.metadataRecord) as readonly [readonly [string, number, number, Uint8Array], string, hl.HybridPair];
		const epochNum = Number(fields[2]);
		const ep = await this.roomEpoch(convId, epochNum);
		hl.requireValid(ep.stampBody);
		const stamp = unpack(ep.stampBody) as hl.StampBody;
		const revision = stamp[13].find(([id]) => id === room.ownerId);
		hl.requireValid(revision);
		let signerKey: hl.HybridPair;
		if (stamp[6] === room.ownerId && stamp[7] === signerDeviceId) {
			signerKey = (await this.signer(room.ownerId, signerDeviceId, Number(stamp[8]), Number(revision[1]), convId)).key;
		} else {
			// A second device may rename the room after this epoch began. Bind its
			// certificate to the owner's identity generation at that epoch.
			const { dir, value, ik } = await this.signerDirectory(room.ownerId, signerDeviceId, Number(revision[1]), convId);
			const cert = dir.devices.find(d => d.deviceId === signerDeviceId)?.ownerCert ?? dir.previousSignerCert;
			hl.requireValid(cert);
			signerKey = certifiedKey(account.origin, room.ownerId, value[1], ik, signerDeviceId, cert);
		}
		return roomOperations(account, this.conversations).decryptRoomMetadata(roomId, ep.commitHash, room.metaRev, room.metadataCiphertext, room.metadataRecord, signerKey, signerKey);
	}

	private async roomEpoch(convId: string, epoch: number) {
		const { api, signal } = this.directory;
		const page = await api<EpochPage>('heartlink/epochs/get', { convId, fromEpoch: epoch, limit: 1 }, signal);
		const item = page.items[0];
		hl.requireValid(item && item.epoch === epoch);
		return this.epochAt(convId, epoch, item.commitHash, item);
	}

	// Work on one recipient at a time so visible messages can preempt the next batch.
	async shareRoomHistory(roomId: string) {
		const { api, signal, account } = this.directory;
		const { origin, userId } = account;
		const pending = await api<entities.HeartlinkRoomsPendingHistoryResponse>('heartlink/rooms/pending-history', { roomId }, signal);
		if (pending.refreshMetadata) {
			// Members with no history must receive only a fresh encryption of the current name and description.
			const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
			hl.requireValid(room.id === roomId && room.ownerId === userId && room.metaRev && room.metadataRecord && room.metadataCiphertext);
			const metadata = await this.readMetadata(room).catch(error => {
				// After a reset the owner can enter a new title and still grant accessible history.
				if (errorCode(error, 'VERIFICATION_FAILED') !== 'PREVIOUS_IDENTITY') throw error;
				return null;
			});
			if (metadata) {
				const current = await this.current({ roomId }, false);
				const meta = await roomOperations(account, this.conversations).encryptRoomMetadata(roomId, current.epochHash, room.metaRev + 1, metadata.name, metadata.description);
				await api('chat/rooms/update', { roomId, metadataRecord: meta.record, metadataCiphertext: meta.cipher }, signal);
			}
		}
		const target = pending.items[0];
		if (!target) return false;
		const convId = this.convId({ roomId });
		const join = await this.roomEpoch(convId, target.joinedEpoch);
		const commit = unpack(join.manifest) as hl.EpochCommit;
		const [header] = commit;
		const [accounts, , , authorization] = unpack(join.membershipAuth) as readonly [
			readonly (readonly hl.Cbor[])[], hl.Cbor, hl.Cbor, readonly [readonly [readonly hl.Cbor[], string, hl.HybridPair], hl.Cbor],
		];
		const [[fields, deviceId, signature]] = authorization;
		hl.requireValid(join.stampBody && join.serverStamp);
		const stamp = unpack(join.stampBody) as hl.StampBody;
		hl.requireValid(header[4] === 'join' && stamp[6] === target.userId && hl.sameCbor(hl.hashStructure(authorization), commit[1]) &&
			hl.sameCbor(hl.computeAccessHash(origin, header[6], header[5], accounts, [], true, 1), header[7]));
		const [owner, member] = await Promise.all([this.directory.get(userId), this.directory.get(target.userId)]);
		const identity = member.identity;
		const [root, , issuerId] = await account.keys();
		hl.requireValid(owner.identity.ik === pack(root[2]) && fields[0] === roomId && fields[2] === target.userId &&
			fields[3] === identity.identityGen && hl.sameCbor(fields[4], hl.hashStructure(pair(identity.ik))) && fields[5] === root[0] &&
			Number(fields[7]) > Number(stamp[8]) && hl.hybridVerify(origin, 'room-invite', fields, signature, deviceKey(origin, owner, deviceId, false)));
		const inboxKey = this.inboxKey(member);
		const items = pending.items.filter(i => i.userId === target.userId && i.joinedEpoch === join.epoch).slice(0, 4);
		const epochs: string[] = [];
		for (const item of items) {
			hl.requireValid(item.epoch > 0 && item.epoch < join.epoch);
			epochs.push((await this.roomEpoch(convId, item.epoch)).commitHash);
		}
		const joinReceiptHash = hl.hashStructure([stamp, pair(join.serverStamp)]);
		const grants = await this.conversations.history({
			roomId, epochs, joinReceiptHash, joinEpoch: join.epoch, policyRev: Number(fields[6]), historyVisibleToNewMembers: true,
			grantee: { kind: 'account', id: target.userId, gen: identity.inboxGen, publicKey: inboxKey },
		});
		for (const { epoch, record, envelope } of grants) {
			await api('heartlink/envelopes/grant', { roomId, userId: target.userId, epoch, record, envelope,
				joinReceiptHash: hl.toBase64Url(joinReceiptHash), grantId: hl.toBase64Url(hl.hashStructure([joinReceiptHash, issuerId])) }, signal);
		}
		return pending.items.length > items.length || pending.items.length === 16;
	}

	async updateRoom(roomId: string, input: RoomUpdate) {
		const { api, account, signal } = this.directory;
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		hl.requireValid(room.id === roomId && room.protocolVersion === 1 && room.metaRev != null && room.policyRev != null);
		const current = await this.current({ roomId }, false);
		const meta = await roomOperations(account, this.conversations).encryptRoomMetadata(roomId, current.epochHash, room.metaRev + 1, input.name, input.description);
		const body = [roomId, room.policyRev + 1, input.historyVisibleToNewMembers];
		const [, , deviceId, , sk] = await account.keys();
		return api<entities.ChatRoomsUpdateResponse>('chat/rooms/update', { roomId, metadataCiphertext: meta.cipher, metadataRecord: meta.record,
			...(room.historyVisibleToNewMembers === input.historyVisibleToNewMembers ? {} : {
				historyVisibleToNewMembers: input.historyVisibleToNewMembers, policyRecord: pack([body, deviceId, hl.hybridSign(account.origin, 'room-policy', body, sk)]),
			}) }, signal);
	}

	async inviteToRoom(roomId: string, inviteeId: string) {
		const { api, account, signal } = this.directory;
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		if (room.protocolVersion !== 1) {
			return api<entities.ChatRoomsInvitationsCreateResponse>('chat/rooms/invitations/create', { roomId, userId: inviteeId }, signal);
		}
		let inviteeDir: Directory | null = null;
		try {
			inviteeDir = await this.directory.get(inviteeId);
		} catch (error) {
			const code = errorCode(error, 'VERIFICATION_FAILED');
			if (code !== 'UPGRADE_REQUIRED') throw error;
		}
		if (!inviteeDir) {
			return api<entities.ChatRoomsInvitationsCreateResponse>('chat/rooms/invitations/create', { roomId, userId: inviteeId }, signal);
		}
		const [root] = await account.keys();
		// The invitation is signed before insertion. Ask the server for a time-sortable Misskey ID.
		const { roomId: inviteId } = await api<entities.HeartlinkRoomsReserveResponse>('heartlink/rooms/reserve', {}, signal);
		const expiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
		const record = await roomOperations(account, this.conversations).signInvitation({
			roomId,
			inviteId,
			invitee: [inviteeId, inviteeDir.identity.identityGen, pair(inviteeDir.identity.ik)],
			ownerIdentityGen: root[0],
			policyRev: room.policyRev ?? 1,
			expiry,
			metaRev: null,
			previewEnvelope: null,
		});
		return api<entities.ChatRoomsInvitationsCreateResponse>('chat/rooms/invitations/create', { roomId, userId: inviteeId, record }, signal);
	}

	async joinRoom(roomId: string, inviteId?: string) {
		const { api, account, signal } = this.directory;
		const { origin, userId } = account;
		let resolvedInviteId = inviteId;
		let untilId: string | undefined;
		while (!resolvedInviteId) {
			const inbox = await api<entities.ChatRoomsInvitationsInboxResponse>('chat/rooms/invitations/inbox', { limit: 100, untilId }, signal);
			const invitation = inbox.find(item => item.room.id === roomId);
			if (invitation && !invitation.signedInvite) throw new Error('INVITE_REISSUE_REQUIRED');
			resolvedInviteId = invitation?.id;
			if (inbox.length < 100 || untilId === inbox.at(-1)?.id) break;
			untilId = inbox.at(-1)?.id;
		}
		if (!resolvedInviteId) throw new Error('INVITE_REISSUE_REQUIRED');
		const ctx = await api<entities.HeartlinkRoomsJoinContextResponse>('heartlink/rooms/join-context', { roomId, inviteId: resolvedInviteId }, signal);
		hl.requireValid(ctx.convId === this.convId({ roomId }) && ctx.ownerId !== userId);
		const [root, , deviceId, , dk] = await account.keys();
		const acceptFields = [roomId, resolvedInviteId, userId, hl.hashStructure(unpack(ctx.signedInvite)), hl.fromBase64Url(ctx.head.commitHash), ctx.rosterRev, ctx.policyRev];
		const record = pack([acceptFields, deviceId, hl.hybridSign(origin, 'room-accept', acceptFields, dk)]);
		const floorByUser = new Map<string, number>();
		for (const bundle of ctx.bundles) floorByUser.set(bundle.userId, bundle.historyFloor);
		floorByUser.set(userId, ctx.historyVisibleToNewMembers ? 1 : ctx.head.epoch + 1);
		const ids = [...floorByUser.keys()].sort((a, b) => hl.compareBytes(hl.encodeCbor(a), hl.encodeCbor(b)));
		const dirs = await Promise.all(ids.map(id => this.directory.get(id)));
		const selfDir = dirs.find(d => d.identity.userId === userId);
		hl.requireValid(selfDir && selfDir.identity.ik === pack(root[2]) && selfDir.identity.identityGen === root[0], 'IDENTITY_CHANGED');
		const owner = dirs.find(d => d.identity.userId === ctx.ownerId);
		hl.requireValid(owner);
		const [fields, signer] = unpack(ctx.signedInvite) as readonly [readonly hl.Cbor[], string, hl.HybridPair];
		await roomOperations(account, this.conversations).verifyInvitation({
			roomId, inviteId: resolvedInviteId, invitee: [userId, root[0], root[2]], ownerIdentityGen: owner.identity.identityGen,
			policyRev: ctx.policyRev, expiry: Number(fields[7]), metaRev: fields[9] === null ? null : Number(fields[9]), previewEnvelope: ctx.previewEnvelope,
		}, ctx.signedInvite, deviceKey(origin, owner, signer));
		const rosterHash = hl.computeRosterHash(origin, dirs.map(({ identity: i }) => [i.userId, i.identityGen, i.userId === ctx.ownerId ? 'owner' : 'member', floorByUser.get(i.userId)!]));
		const directoryRev = dirs.map(({ identity: i }) => [i.userId, i.directoryRev] as const);
		const recipients: Recipient[] = [];
		const accounts = dirs.map(d => {
			const i = d.identity;
			const key = this.inboxKey(d);
			recipients.push({ kind: 'account', id: i.userId, gen: i.inboxGen, publicKey: key });
			return [i.userId, i.identityGen, i.inboxGen, hl.sha384(key), i.securityRev, hl.T(origin, 'device', deviceRows(d))];
		});
		const authorization = [unpack(ctx.signedInvite), unpack(record)];
		const created = await this.conversations.create({
			convId: hl.fromBase64Url(ctx.convId),
			epoch: ctx.head.epoch + 1,
			parent: hl.fromBase64Url(ctx.head.commitHash),
			rosterRev: ctx.rosterRev + 1,
			reason: 'join',
			directoryRev,
			rosterHash,
			accessHash: hl.computeAccessHash(origin, rosterHash, directoryRev, accounts, [], ctx.historyVisibleToNewMembers, 1),
			operationProofHash: hl.hashStructure(authorization),
			recipients,
		});
		return api<entities.ChatRoomsJoinResponse>('chat/rooms/join', {
			roomId,
			inviteId: resolvedInviteId,
			record,
			epochCommit: {
				commit: created.commit,
				envelopes: created.envelopes,
				opId: crypto.randomUUID(),
				expectedParent: ctx.head.commitHash,
				expectedAccessRev: ctx.accessRev,
			},
		}, signal);
	}

	async leaveRoom(roomId: string) {
		const { api, account, signal } = this.directory;
		const { origin, userId } = account;
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		if (room.protocolVersion !== 1) {
			await api('chat/rooms/leave', { roomId }, signal);
			return;
		}
		hl.requireValid(room.rosterRev != null);
		const head = await api<EpochPage>('heartlink/epochs/get', { convId: this.convId({ roomId }), limit: 1 }, signal);
		const opId = crypto.randomUUID();
		const [, , deviceId, , dk] = await account.keys();
		const body = [roomId, userId, hl.fromBase64Url(head.headHash), room.rosterRev, opId];
		const record = pack([body, deviceId, hl.hybridSign(origin, 'room-leave', body, dk)]);
		await api('chat/rooms/leave', { roomId, opId, record }, signal);
	}

	async terminateRoom(roomId: string) {
		const { api, account, signal } = this.directory;
		const { origin, userId } = account;
		const convId = this.convId({ roomId });
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		hl.requireValid(room.id === roomId && room.protocolVersion === 1 && room.rosterRev != null);
		const head = await api<EpochPage>('heartlink/epochs/get', { convId, limit: 1 }, signal);
		const opId = crypto.randomUUID();
		const authority = room.ownerId === userId ? 'owner' : 'moderation';
		const [, , deviceId, , dk] = await account.keys();
		const body = [roomId, hl.fromBase64Url(convId), hl.fromBase64Url(head.headHash), room.rosterRev, opId, authority, userId];
		const record = authority === 'owner' ? pack([body, deviceId, hl.hybridSign(origin, 'room-end', body, dk)]) : undefined;
		await api('chat/rooms/delete', { roomId, authority, expectedParent: head.headHash, expectedRev: room.rosterRev, opId, record }, signal);
	}
}
