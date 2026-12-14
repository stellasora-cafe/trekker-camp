/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { pack, unpack } from './account-keys.js';
import type { AccountKeys } from './account-keys.js';
import type { DirectoryClient } from './directory.js';
import type { ApiTransport } from './transport.js';
import type { InitialCommit } from './runtime.js';

export interface Recipient { kind: 'account' | 'agent'; id: string; gen: number; publicKey: Uint8Array }
export type MessageTarget = { toUserId: string } | { toRoomId: string };
export interface EpochSetup {
	convId: Uint8Array; epoch: number; parent: Uint8Array; rosterRev: number; reason: string; directoryRev: hl.DirectoryRev;
	rosterHash: Uint8Array; accessHash: Uint8Array; operationProofHash: Uint8Array; recipients: Recipient[]; ek?: Uint8Array;
}

export interface SendInput {
	epochHash: string;
	body: hl.MessageBody;
	capabilities?: readonly hl.FileCapability[];
	kind?: hl.MessageKind;
	targetId?: string;
	prevDeviceMsgHash?: Uint8Array;
	reactionEventId?: string;
}

export interface StampedMessage { wire: string; stampBody: string; serverStamp: string }
export interface SendReceipt extends StampedMessage { id: string; convId: string; convSeq: string }

interface FrozenSend {
	binding: string;
	intent?: string;
	endpoint: string;
	params: Record<string, unknown>;
	reactionKey?: string;
}

export function readStamped(msg: StampedMessage) {
	const wire = unpack(msg.wire) as hl.MessageWire;
	const stamp: hl.DeliveryStamp = [unpack(msg.stampBody) as hl.StampBody, unpack(msg.serverStamp) as hl.HybridPair];
	return { wire, stamp };
}

export class Conversations {
	constructor(private account: AccountKeys, private directory: DirectoryClient) {}

	private async recipientKey(envelope: hl.Envelope, rows: readonly (readonly hl.Cbor[])[]) {
		const hash = hl.hashStructure(envelope);
		const row = rows.find(r => r[0] === 'account' && r[1] === this.account.userId && hl.sameCbor(r[3], hash));
		hl.requireValid(row && row.length === 4 && typeof row[2] === 'number');
		return this.account.inboxFor(this.directory, row[2]);
	}

	async epoch(hash: string) {
		const raw = await this.account.store.loadSecret('epoch:' + hash);
		if (!raw) throw new Error('REKEY_REQUIRED');
		const [key, header] = hl.decodeCbor(raw) as readonly [Uint8Array, hl.EpochHeader];
		return { key, header };
	}

	private async remember(commit: hl.EpochCommit, ek: Uint8Array) {
		const hash = hl.toBase64Url(hl.hashStructure(commit));
		await this.account.store.saveSecret('epoch:' + hash, hl.encodeCbor([ek, commit[0]]));
		return hash;
	}

	async create(input: EpochSetup) {
		const { origin } = this.account;
		const [, , deviceId, , secret] = await this.account.keys();
		const ek = input.ek ?? hl.randomBytes(32);
		const commitment = hl.computeEpochCommit(ek, origin, input.convId, input.epoch, input.parent, input.rosterHash, input.accessHash);
		const header: hl.EpochHeader = [input.convId, input.epoch, input.parent, input.rosterRev, input.reason, input.directoryRev,
			input.rosterHash, input.accessHash, commitment, deviceId, 1];
		const headHash = hl.hashStructure(header);
		const envelopes = await Promise.all(input.recipients.map(async r => {
			const envelope = await hl.wrapKey(origin, r.publicKey, ek, ['epoch-key', headHash, r.kind, r.id, r.gen]);
			return { recipientId: r.id, envelope: pack(envelope), row: [r.kind, r.id, r.gen, hl.hashStructure(envelope)] as const };
		}));
		const rows = envelopes.map(e => e.row);
		const commit = hl.buildEpochCommit(origin, header, input.operationProofHash, rows, secret);
		return { epochHash: await this.remember(commit, ek), commit: pack(commit), rows, envelopes: envelopes.map(({ recipientId, envelope }) => ({ recipientId, envelope })) };
	}

	async accept(commitBytes: string, envelopes: readonly (readonly hl.Cbor[])[], envelopeBytes: string, signerKey: hl.HybridPair) {
		const { origin, userId } = this.account;
		const commit = unpack(commitBytes) as hl.EpochCommit;
		const envelope = unpack(envelopeBytes) as hl.Envelope;
		const { inbox, gen } = await this.recipientKey(envelope, envelopes);
		const pair = hl.xwingKeyGenFromSeed(inbox);
		const ek = await hl.unwrapKey(origin, pair.secretKey, pair.publicKey, envelope, ['epoch-key', hl.hashStructure(commit[0]), 'account', userId, gen]);
		hl.requireValid(hl.verifyEpochCommit(origin, commit, signerKey, ek, envelopes));
		return this.remember(commit, ek);
	}

	// The appeal path authenticates the exact commit hash with the pinned delivery key.
	async acceptStampedEpoch(commit: hl.EpochCommit, rows: readonly (readonly hl.Cbor[])[], encoded: string) {
		const { origin, userId } = this.account;
		const envelope = unpack(encoded) as hl.Envelope;
		hl.requireValid(hl.sameCbor(commit[2], hl.T(origin, 'envelopes', rows)));
		const { inbox, gen } = await this.recipientKey(envelope, rows);
		const pair = hl.xwingKeyGenFromSeed(inbox);
		const header = commit[0];
		const key = await hl.unwrapKey(origin, pair.secretKey, pair.publicKey, envelope, ['epoch-key', hl.hashStructure(header), 'account', userId, gen]);
		hl.requireValid(hl.sameCbor(header[8], hl.computeEpochCommit(key, origin, header[0], header[1], header[2], header[6], header[7])));
		return this.remember(commit, key);
	}

	async encrypt(input: SendInput, target?: MessageTarget) {
		const { origin, userId, store } = this.account;
		const { key, header } = await this.epoch(input.epochHash);
		if (target) {
			const convId = 'toRoomId' in target ? hl.computeRoomConvId(origin, target.toRoomId) : hl.computeDmConvId(origin, userId, target.toUserId);
			hl.requireValid(hl.sameCbor(header[0], convId));
		}
		const [, , deviceId, , secret] = await this.account.keys();
		const { n, clientMsgId } = await store.reserveSenderCounter(hl.toBase64Url(header[0]), String(header[1]), deviceId);
		const chain = await store.transaction('readonly', tx => tx.get<{ hash: Uint8Array }>('chain:' + input.epochHash + ':' + deviceId));
		const hdr: hl.MessageHeader = [1, 1, header[0], header[1], hl.fromBase64Url(input.epochHash), input.kind ?? 'message',
			input.targetId ?? null, userId, deviceId, null, clientMsgId, n, input.prevDeviceMsgHash ?? chain?.hash ?? null, input.reactionEventId ?? null];
		return pack(await hl.encryptMessageWire(origin, key, hdr, input.body, input.capabilities ?? [], secret));
	}

	private async frozen(requestId: string): Promise<FrozenSend | undefined> {
		const bytes = await this.account.store.loadSecret('outgoing:' + requestId);
		return bytes && JSON.parse(new TextDecoder().decode(bytes));
	}

	async discard(requestId: string) {
		await this.account.store.transaction('readwrite', async tx => tx.remove('secret:outgoing:' + requestId));
	}

	async prepareSend(requestId: string, target: MessageTarget, input: SendInput, initialCommit?: InitialCommit, intent?: string) {
		const binding = pack(hl.hashStructure(['toRoomId' in target ? ['room', target.toRoomId] : ['dm', target.toUserId],
			input.epochHash, input.body, input.capabilities ?? [], input.kind ?? 'message', input.targetId ?? null, input.prevDeviceMsgHash ?? null,
			input.reactionEventId ?? null, initialCommit ? [initialCommit.opId, initialCommit.commit, initialCommit.expectedAccessRev, initialCommit.expectedParent,
				initialCommit.envelopes.map(e => [e.recipientId, e.envelope])] : null]));
		const existing = await this.frozen(requestId);
		if (existing && intent) {
			// One encrypted outbox entry per locked device/conversation. Only a
			// retry of the same action may reuse its signed wire and client ID.
			if (existing.intent === intent) return;
			await this.discard(requestId);
		} else if (existing) {
			hl.requireValid(binding === existing.binding, 'HEARTLINK_CONFLICT');
			return;
		}
		const wire = await this.encrypt(input, target);
		const control = input.kind && input.kind !== 'message';
		const endpoint = control ? 'chat/messages/' + input.kind : 'chat/messages/create-to-' + ('toUserId' in target ? 'user' : 'room');
		const fields = control ? { messageId: input.targetId } : target;
		const params = { ...fields, wire, encryptionVersion: 1, expectedEpochHash: input.epochHash, initialCommit };
		const reactionKey = input.kind === 'react' || input.kind === 'unreact' ? 'reaction:' + pack(hl.hashStructure([hl.toBase64Url((unpack(wire) as hl.MessageWire)[0][2]), input.targetId!, input.body[2]])) : undefined;
		try {
			await this.account.store.saveSecret('outgoing:' + requestId, new TextEncoder().encode(JSON.stringify({ binding, intent, endpoint, params, reactionKey })), true);
		} catch (error) {
			if ((error as Error).message !== 'HEARTLINK_CONFLICT' || (await this.frozen(requestId))?.binding !== binding) throw error;
		}
	}

	async submitFrozen(api: ApiTransport, signal: AbortSignal, requestId: string, siteKey: hl.HybridPair): Promise<SendReceipt> {
		const item = await this.frozen(requestId);
		hl.requireValid(item, 'INVALID_HEARTLINK_REQUEST');
		const response = await api<Omit<SendReceipt, 'wire'> & { wire?: string }>(item.endpoint, item.params, signal);
		hl.requireValid(response && (response.wire === undefined || response.wire === item.params.wire));
		const { id, convId, convSeq, stampBody, serverStamp } = response;
		const result = { id, convId, convSeq, stampBody, serverStamp, wire: String(item.params.wire) };
		const { wire, stamp } = readStamped(result);
		hl.requireValid(stamp[0][0] === this.account.origin && hl.sameCbor(stamp[0][11], hl.computeWireHash(wire)) &&
			stamp[0][2] === result.id && hl.toBase64Url(stamp[0][1]) === result.convId && String(stamp[0][3]) === result.convSeq);
		hl.requireValid(hl.verifyDeliveryStamp(this.account.origin, stamp, wire, siteKey));
		if (item.reactionKey && wire[0][5] === 'react') await this.account.store.saveSecret(item.reactionKey, hl.encodeCbor(result.id));
		await this.recordDelivery(wire, result.convSeq, requestId, item.reactionKey);
		return result;
	}

	async recordDelivery(wire: hl.MessageWire, seq: string, requestId?: string, reactionKey?: string) {
		return this.account.store.transaction('readwrite', async tx => {
			if (reactionKey && wire[0][5] === 'unreact') tx.remove('secret:' + reactionKey);
			const id = 'chain:' + hl.toBase64Url(wire[0][4]) + ':' + wire[0][8];
			const prior = await tx.get<{ seq: string }>(id);
			if (requestId) tx.remove('secret:outgoing:' + requestId);
			if (prior && BigInt(prior.seq) >= BigInt(seq)) return false;
			tx.put(id, { seq, hash: hl.computeWireHash(wire) });
			return true;
		});
	}

	async decrypt(msg: StampedMessage, deviceKey: hl.HybridPair, siteKey: hl.HybridPair) {
		const { origin } = this.account;
		const { wire, stamp } = readStamped(msg);
		hl.requireValid(hl.verifyDeliveryStamp(origin, stamp, wire, siteKey));
		const { key, header } = await this.epoch(hl.toBase64Url(wire[0][4]));
		hl.requireValid(hl.sameCbor(header.slice(0, 2), wire[0].slice(2, 4)));
		return hl.decryptAndVerifyMessageWire(origin, key, wire, deviceKey);
	}

	async roomKey(roomId: string, hash: string) {
		const { key, header } = await this.epoch(hash);
		hl.requireValid(hl.sameCbor(hl.computeRoomConvId(this.account.origin, roomId), header[0]));
		return { key, header };
	}

	async history(input: HistoryGrant) {
		const { origin } = this.account;
		hl.requireValid(input.historyVisibleToNewMembers && input.epochs.length > 0 && input.grantee.kind === 'account');
		const [, , deviceId, , secret] = await this.account.keys();
		const records = await Promise.all(input.epochs.map(async hash => {
			const { key, header } = await this.roomKey(input.roomId, hash);
			hl.requireValid(header[1] < input.joinEpoch);
			const ctx = ['epoch-key', hl.hashStructure(header), 'account', input.grantee.id, input.grantee.gen];
			const envelope = await hl.wrapKey(origin, input.grantee.publicKey, key, ctx);
			const row = ['account', input.grantee.id, input.grantee.gen, hl.hashStructure(envelope)];
			const root = hl.T(origin, 'envelopes', [row]);
			const fields = [input.roomId, input.policyRev, input.grantee.id, input.joinReceiptHash, header[1], header[1], root];
			return { epoch: Number(header[1]), hash, envelope: pack(envelope), record: pack([fields, deviceId, hl.hybridSign(origin, 'history-grant', fields, secret)]) };
		}));
		records.sort((a, b) => a.epoch - b.epoch);
		hl.requireValid(new Set(records.map(r => r.epoch)).size === records.length);
		return records;
	}

	async acceptHistory(input: Omit<HistoryGrant, 'grantee' | 'epochs'>, grant: { envelope: string; record: string; keyGen?: number }, commitBytes: string, trustedEpochHash: string, issuer: hl.HybridPair) {
		const { origin, userId } = this.account;
		const { inbox, gen } = await this.account.inboxFor(this.directory, grant.keyGen);
		const commit = unpack(commitBytes) as hl.EpochCommit;
		const header = commit[0];
		hl.requireValid(input.historyVisibleToNewMembers && Number(header[1]) < input.joinEpoch &&
			hl.toBase64Url(hl.hashStructure(commit)) === trustedEpochHash && hl.sameCbor(hl.computeRoomConvId(origin, input.roomId), header[0]));
		const envelope = unpack(grant.envelope) as hl.Envelope;
		const root = hl.T(origin, 'envelopes', [['account', userId, gen, hl.hashStructure(envelope)]]);
		const [fields, , sig] = unpack(grant.record) as readonly [hl.Cbor, string, hl.HybridPair];
		hl.requireValid(hl.sameCbor(fields, [input.roomId, input.policyRev, userId, input.joinReceiptHash, header[1], header[1], root]) &&
			hl.hybridVerify(origin, 'history-grant', fields, sig, issuer));
		const pair = hl.xwingKeyGenFromSeed(inbox);
		const key = await hl.unwrapKey(origin, pair.secretKey, pair.publicKey, envelope, ['epoch-key', hl.hashStructure(header), 'account', userId, gen]);
		hl.requireValid(hl.sameCbor(header[8], hl.computeEpochCommit(key, origin, header[0], header[1], header[2], header[6], header[7])));
		return this.remember(commit, key);
	}
}

export interface HistoryGrant {
	roomId: string; policyRev: number; historyVisibleToNewMembers: boolean; grantee: Recipient; joinReceiptHash: Uint8Array;
	joinEpoch: number; epochs: string[];
}
