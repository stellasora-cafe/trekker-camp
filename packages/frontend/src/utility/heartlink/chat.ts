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
import type { Conversations, Recipient, SendInput } from './conversations.js';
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
type EpochPage = entities.HeartlinkEpochsGetResponse;
type Epoch = EpochPage['items'][number];
type Envelope = entities.HeartlinkEnvelopesListResponse['items'][number];
export const envelopeBytes = (e: Envelope) => pack([hl.fromBase64Url(e.kemCt), unpack(e.sealedKey)]);

export class ChatClient {
	constructor(readonly directory: DirectoryClient, readonly conversations: Conversations, private search: LocalSearchIndex) {}

	private convId(target: ChatTarget) {
		const { origin, userId } = this.directory.account;
		hl.requireValid(Boolean(target.userId) !== Boolean(target.roomId));
		return hl.toBase64Url(target.roomId ? hl.computeRoomConvId(origin, target.roomId) : hl.computeDmConvId(origin, userId, target.userId!));
	}

	private async signer(userId: string, deviceId: string, timestamp: number, rev: number, convId: string) {
		const { account } = this.directory;
		const peerConv = userId !== account.userId && convId === hl.toBase64Url(hl.computeDmConvId(account.origin, account.userId, userId)) ? convId : undefined;
		const dir = await this.directory.get(userId, peerConv, rev - 1);
		const history = dir.history.find(r => eventOf(r.event)[1][0] === rev);
		hl.requireValid(history);
		const [row, value, ik, signature] = eventOf(history.event);
		const [encodedIk, inbox, rows] = unpack(history.snapshot) as readonly [string, string, readonly (readonly hl.Cbor[])[]];
		hl.requireValid(hl.sameCbor(ik, pair(encodedIk)) && hl.sameCbor(value[2], hl.hashStructure(ik)) && hl.sameCbor(value[4], hl.hashStructure(unpack(inbox))) &&
			hl.sameCbor(value[6], hl.T(account.origin, 'device', rows)) && hl.sameCbor(row[5], hl.sha384(hl.domainEncode(account.origin, 'directory-value', [value]))) &&
			hl.hybridVerify(account.origin, 'kt-event', ['heartlink-directory-v1', ...row.slice(0, 6)], signature, row[0] === 'reset' ? pair(dir.siteKeys.directory) : ik));
		const device = dir.devices.find(d => d.deviceId === deviceId);
		const certBytes = device?.ownerCert ?? dir.kt.certificates.find(c => (unpack(c.cert) as readonly [readonly hl.Cbor[]])[0][5] === deviceId)?.cert;
		hl.requireValid(certBytes);
		const cert = unpack(certBytes);
		const [body, sig] = cert as readonly [readonly hl.Cbor[], hl.HybridPair];
		if (device) {
			hl.requireValid(rows.some(r => hl.sameCbor(r, [deviceId, hl.hashStructure(cert), 'active'])) &&
				body[0] === userId && body[1] === value[1] && body[2] === deviceId && body[3] === 'full' && Number(body[6]) <= timestamp && timestamp < Number(body[7]) &&
				hl.hybridVerify(account.origin, 'device', body, sig, ik));
		} else {
			hl.requireValid(body[1] === account.origin && body[2] === userId && body[3] === value[1] && body[5] === deviceId && body[9] === 'read_write' &&
				Number(body[13]) <= timestamp && timestamp < Number(body[14]) && hl.hybridVerify(account.origin, 'delegation', body, sig, ik));
		}
		return { key: body[device ? 4 : 6] as hl.HybridPair, chain: [ik, unpack(inbox), cert], event: unpack(history.event), securityRev: value[5], gen: value[1], ik, cert };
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
				for (const [userId] of (unpack(e.manifest) as hl.EpochCommit)[0][5]) {
					const dir = await this.directory.get(userId);
					const issuer = dir.devices.find(d => d.deviceId === signerId && !d.revokedAt);
					if (!issuer) continue;
					const [cert, sig] = unpack(issuer.ownerCert) as readonly [readonly hl.Cbor[], hl.HybridPair];
					hl.requireValid(cert[0] === userId && cert[2] === signerId && cert[3] === 'full' &&
						hl.hybridVerify(account.origin, 'device', cert, sig, pair(dir.identity.ik)));
					return this.conversations.acceptHistory({ roomId, policyRev, historyVisibleToNewMembers: true, joinReceiptHash, joinEpoch: join.epoch },
						{ record: item.grantSig, envelope: envelopeBytes(item) }, e.manifest, e.commitHash, cert[4] as hl.HybridPair);
				}
			}
			if (!page.hasMore) throw new Error('VERIFICATION_FAILED');
			hl.requireValid(page.cursor && page.cursor !== cursor);
			cursor = page.cursor;
		}
	}

	async epochAt(convId: string, epoch: number, hash: string) {
		const { api, signal, account } = this.directory;
		const page = await api<EpochPage>('heartlink/epochs/get', { convId, fromEpoch: epoch, limit: 1 }, signal);
		const e = page.items[0];
		hl.requireValid(e && e.epoch === epoch && e.convId === convId && e.commitHash === hash && e.stampBody && e.serverStamp);
		const stamp = unpack(e.stampBody) as hl.StampBody;
		const commit = unpack(e.manifest) as hl.EpochCommit;
		hl.requireValid(hl.toBase64Url(hl.hashStructure(commit)) === hash && stamp[0] === account.origin && stamp[4] === 'epoch' &&
			hl.sameCbor(stamp[1], commit[0][0]) && hl.toBase64Url(stamp[1]) === convId && commit[0][1] === epoch && stamp[7] === commit[0][9] &&
			hl.toBase64Url(stamp[11]) === hash && hl.hybridVerify(account.origin, 'delivery', stamp, pair(e.serverStamp), await this.directory.siteKey('delivery')));
		if (!await account.store.loadSecret('epoch:' + hash)) {
			const env = await api<entities.HeartlinkEnvelopesListResponse>('heartlink/envelopes/list', { convId, fromEpoch: epoch, limit: 1 }, signal);
			const item = env.items.find(v => v.epoch === epoch && v.recipientId === account.userId && v.recipientKind === 'account');
			hl.requireValid(item);
			if (item.purpose === 'history') {
				await this.acceptHistory(e, item, await this.directory.siteKey('delivery'));
				return e;
			}
			const rev = stamp[13].find(([id]) => id === stamp[6]);
			hl.requireValid(rev && stamp[7]);
			const signer = await this.signer(stamp[6], stamp[7], Number(stamp[8]), Number(rev[1]), convId);
			const [, rows] = unpack(e.membershipAuth) as readonly [hl.Cbor, readonly (readonly hl.Cbor[])[]];
			await this.conversations.accept(e.manifest, rows, envelopeBytes(item), signer.key);
		}
		return e;
	}

	private async dmCommit(peer: string, convId: string, head?: EpochPage) {
		const { account } = this.directory;
		const { userId, origin } = account;
		const dirs = await Promise.all([this.directory.get(userId), this.directory.get(peer, convId)]);
		const [root] = await account.keys();
		hl.requireValid(dirs[0].identity.ik === pack(root[2]) && dirs[0].identity.identityGen === root[0], 'IDENTITY_CHANGED');
		dirs.sort((a, b) => hl.compareBytes(hl.encodeCbor(a.identity.userId), hl.encodeCbor(b.identity.userId)));
		const directoryRev = dirs.map(({ identity: i }) => [i.userId, i.directoryRev] as const);
		const rosterHash = hl.computeRosterHash(origin, dirs.map(({ identity: i }) => [i.userId, i.identityGen, 'dm', 1]));
		const recipients: Recipient[] = [];
		const accounts = dirs.map(d => {
			const i = d.identity;
			const bundle = unpack(i.inboxBundle) as readonly hl.Cbor[];
			hl.requireValid(d.activeInboxBundle === i.inboxBundle && Number(bundle[4]) <= Date.now() && Date.now() < Number(bundle[5]), 'REKEY_REQUIRED');
			const key = bundle[3] as Uint8Array;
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

	private async roomRekey(roomId: string, convId: string, head: EpochPage) {
		const { api, account, signal } = this.directory;
		const { origin } = account;
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		hl.requireValid(room.id === roomId && room.protocolVersion === 1 && room.rosterRev && typeof room.historyVisibleToNewMembers === 'boolean' && room.currentEpoch === head.currentEpoch);
		const site = await this.directory.siteKey('delivery');
		let cursor = '';
		let headSeq = 0n;
		let parent: string | undefined;
		let floors = new Map<string, number>();
		for (;;) {
			const page = await api<EpochPage>('heartlink/epochs/get', { convId, limit: 100, ...(cursor ? { cursor } : {}) }, signal);
			for (const e of page.items) {
				hl.requireValid(e.convId === convId && e.stampBody && e.serverStamp && (!parent || parent === e.parentHash));
				const stamp = unpack(e.stampBody) as hl.StampBody;
				const commit = unpack(e.manifest) as hl.EpochCommit;
				const [accounts] = unpack(e.membershipAuth) as readonly [readonly (readonly [string, number])[]];
				hl.requireValid(stamp[4] === 'epoch' && hl.toBase64Url(stamp[1]) === convId && hl.toBase64Url(hl.hashStructure(commit)) === e.commitHash &&
					hl.sameCbor(stamp[11], hl.hashStructure(commit)) && hl.hybridVerify(origin, 'delivery', stamp, pair(e.serverStamp), site));
				const next = new Map(accounts.map(([id]) => [id, floors.get(id) ?? 1]));
				const rosterHash = () => hl.computeRosterHash(origin, accounts.map(([id, gen]) => [id, gen, id === room.ownerId ? 'owner' : 'member', next.get(id)!]));
				if (!hl.sameCbor(rosterHash(), commit[0][6]) && commit[0][4] === 'join') next.set(stamp[6], e.epoch);
				hl.requireValid(hl.sameCbor(rosterHash(), commit[0][6]), 'REKEY_REQUIRED');
				floors = next;
				parent = e.commitHash;
				headSeq = BigInt(stamp[3]);
			}
			if (!page.hasMore) break;
			hl.requireValid(page.cursor && page.cursor !== cursor);
			cursor = page.cursor;
		}
		hl.requireValid(parent === head.headHash, 'STALE_EPOCH');
		const barriers: hl.Cbor[] = [];
		for await (const slot of this.sync(convId)) {
			if (BigInt(slot.convSeq) <= headSeq || !slot.commit) continue;
			hl.requireValid(slot.stampBody && slot.serverStamp && (slot.kind === 'room-leave' || slot.kind === 'room-kick'), 'STALE_EPOCH');
			const body = unpack(slot.stampBody) as hl.StampBody;
			const record = unpack(slot.commit) as readonly [readonly hl.Cbor[], string, hl.HybridPair];
			hl.requireValid(body[4] === slot.kind && String(body[3]) === slot.convSeq && hl.toBase64Url(body[1]) === convId && hl.toBase64Url(body[12]) === parent &&
				hl.sameCbor(body[11], hl.hashStructure(record)) && record[0][0] === roomId && hl.hybridVerify(origin, 'delivery', body, pair(slot.serverStamp), site));
			floors.delete(String(record[0][1]));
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
			hl.requireValid(d.activeInboxBundle === i.inboxBundle);
			const key = (unpack(i.inboxBundle) as hl.Cbor[])[3] as Uint8Array;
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
			await this.epochAt(convId, head.currentEpoch, head.headHash);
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

	private async send(target: ChatTarget, input: ChatInput, kind: hl.MessageKind, messageId?: string, emoji?: string) {
		const { account, api, signal } = this.directory;
		const { origin, store } = account;
		hl.requireValid(!(input.localFile && input.driveFileId));
		if (target.userId && await store.loadSecret(await this.directory.contactId(target.userId))) hl.requireValid((await this.directory.contacts(target.userId)).info.status === 'verified', 'IDENTITY_CHANGED');
		const { convId, epochHash, initialCommit } = await this.current(target, Boolean(input.localFile || input.driveFileId || kind !== 'message'));
		const uploaded = input.localFile ? await uploadAttachment(origin, api, convId, input.localFile, signal) :
			input.driveFileId ? await copyDriveAttachment(origin, api, convId, input.driveFileId, signal) : null;
		const streams = uploaded ? [uploaded.original, ...(uploaded.thumbnail ? [uploaded.thumbnail] : [])] : [];
		const body: hl.MessageBody = [[input.text ?? null, null], streams.map(s => [s.manifest, s.fileHash, [input.localFile?.name ?? null, uploaded?.blurHash ?? null]]), emoji ?? null];
		const reactionKey = 'reaction:' + pack(hl.hashStructure([convId, messageId ?? null, emoji ?? null]));
		const reaction = kind === 'unreact' ? await store.loadSecret(reactionKey) : null;
		const reactionEventId = kind !== 'unreact' ? undefined : reaction ? String(hl.decodeCbor(reaction)) : await this.reactionFor(convId, messageId!, emoji!);
		const params: SendInput = { epochHash, kind, targetId: messageId, body, capabilities: streams.map(s => s.capability), reactionEventId };
		const requestId = crypto.randomUUID();
		await this.conversations.prepareSend(requestId, target.userId ? { toUserId: target.userId } : { toRoomId: target.roomId! }, params, initialCommit);
		const result = await this.conversations.submitFrozen(api, signal, requestId, await this.directory.siteKey('delivery'));
		if (kind === 'delete') await this.search.tombstone(convId, messageId!);
		return result;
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

	async decryptChatMessage(raw: RawMessage) {
		try {
			const { message, wire, stamp, signer, siteKey } = await this.material(raw);
			const { body, capabilities } = await this.conversations.decrypt(message, signer.key, siteKey);
			const attachments: (EncryptedStream & { name?: string | null })[] = body[1].map(([manifest, fileHash, meta]) => ({ manifest, fileHash,
				capability: capabilities.find(c => hl.sameCbor(c[0], manifest[0]))!, name: Array.isArray(meta) && typeof meta[0] === 'string' ? meta[0] : null }));
			if (wire[0][5] === 'delete' && wire[0][6]) await this.search.tombstone(hl.toBase64Url(wire[0][2]), wire[0][6]);
			const text = body[0][0];
			if (wire[0][5] === 'message' && text) await this.search.add(hl.toBase64Url(wire[0][2]), { messageId: raw.id, text, seq: String(stamp[0][3]) });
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
		const bundle = unpack(dir.identity.inboxBundle) as readonly hl.Cbor[];
		hl.requireValid(dir.activeInboxBundle === dir.identity.inboxBundle && Number(bundle[4]) <= Date.now() && Date.now() < Number(bundle[5]), 'REKEY_REQUIRED');
		const inboxKey = bundle[3] as Uint8Array;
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

	async decryptRoomInfo(roomId: string) {
		const { api, account, signal } = this.directory;
		const room = await api<entities.ChatRoomsShowResponse>('chat/rooms/show', { roomId }, signal);
		if (room.protocolVersion !== 1 || !room.metadataCiphertext || !room.metadataRecord || room.metaRev == null) {
			return { name: room.name, description: room.description };
		}
		const convId = this.convId({ roomId });
		const [fields, signerDeviceId] = unpack(room.metadataRecord) as readonly [readonly [string, number, number, Uint8Array], string, hl.HybridPair];
		const epochNum = Number(fields[2]);
		const page = await api<EpochPage>('heartlink/epochs/get', { convId, fromEpoch: epochNum, limit: 1 }, signal);
		const ep = page.items[0];
		hl.requireValid(ep && ep.epoch === epochNum);
		await this.epochAt(convId, ep.epoch, ep.commitHash);
		const ownerDir = await this.directory.get(room.ownerId);
		const dev = ownerDir.devices.find(d => d.deviceId === signerDeviceId);
		hl.requireValid(dev);
		const [cert] = unpack(dev.ownerCert) as readonly [readonly hl.Cbor[], hl.HybridPair];
		const signerKey = cert[4] as hl.HybridPair;
		return roomOperations(account, this.conversations).decryptRoomMetadata(roomId, ep.commitHash, room.metaRev, room.metadataCiphertext, room.metadataRecord, signerKey, signerKey);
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
			historyVisibleToNewMembers: input.historyVisibleToNewMembers, policyRecord: pack([body, deviceId, hl.hybridSign(account.origin, 'room-policy', body, sk)]) }, signal);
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
			if (code !== 'UPGRADE_REQUIRED' && code !== 'HEARTLINK_ACCESS_DENIED' && code !== 'INVALID_HEARTLINK_REQUEST') throw error;
		}
		if (!inviteeDir) {
			return api<entities.ChatRoomsInvitationsCreateResponse>('chat/rooms/invitations/create', { roomId, userId: inviteeId }, signal);
		}
		const [root] = await account.keys();
		const inviteId = crypto.randomUUID().replaceAll('-', '').slice(0, 20);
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
		if (!resolvedInviteId) {
			const inbox = await api<entities.ChatRoomsInvitationsInboxResponse>('chat/rooms/invitations/inbox', { limit: 100 }, signal);
			resolvedInviteId = inbox.find(item => item.room.id === roomId)?.id;
		}
		hl.requireValid(resolvedInviteId, 'HEARTLINK_ACCESS_DENIED');
		const ctx = await api<entities.HeartlinkRoomsJoinContextResponse>('heartlink/rooms/join-context', { roomId, inviteId: resolvedInviteId }, signal);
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
		const rosterHash = hl.computeRosterHash(origin, dirs.map(({ identity: i }) => [i.userId, i.identityGen, i.userId === ctx.ownerId ? 'owner' : 'member', floorByUser.get(i.userId)!]));
		const directoryRev = dirs.map(({ identity: i }) => [i.userId, i.directoryRev] as const);
		const recipients: Recipient[] = [];
		const accounts = dirs.map(d => {
			const i = d.identity;
			const bundle = unpack(i.inboxBundle) as readonly hl.Cbor[];
			hl.requireValid(d.activeInboxBundle === i.inboxBundle && Number(bundle[4]) <= Date.now() && Date.now() < Number(bundle[5]), 'REKEY_REQUIRED');
			const key = bundle[3] as Uint8Array;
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
}
