/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { pack, unpack } from './account-keys.js';
import { envelopeBytes } from './chat.js';
import { readStamped } from './conversations.js';
import { pair } from './directory.js';
import { disclosureOperations } from './disclosure.js';
import type { ChatClient, RawMessage } from './chat.js';
import type { Selection } from './disclosure.js';
import type { entities } from 'misskey-js';

interface Bundle { reportId: string; caseKeyId: string; casePublicKey: string; expiresAt: number; signature: string; signedBundle: string }
export interface AbuseInput { targetUserId: string; convId: string; primaryMessageId: string; contextMessageIds?: string[]; statement: string }
export interface AppealInput { appealId: string; selectedMessageIds: string[]; statement: string; ticket?: string; expectedVersion?: number }
interface Slot { convSeq: string; kind: string; messageId: string | null; fromUserId: string | null; serverCreatedAt: number | null; deleted: boolean }
type Selectable = Slot & { messageId: string };
type Submission = entities.HeartlinkAbuseAppealsSubmitResponse;
type Appeal = entities.HeartlinkAbuseAppealsShowResponse;

export function caseOperations(chat: ChatClient) {
	const { account, api, signal } = chat.directory;
	const { userId, origin } = account;

	async function keyFor(bundle: Partial<Bundle>, convId: string, main: string, role: 'reporter' | 'respondent') {
		hl.requireValid(bundle.caseKeyId && bundle.signedBundle && bundle.signature && bundle.casePublicKey && bundle.expiresAt && bundle.reportId);
		const key = { publicKey: hl.fromBase64Url(bundle.casePublicKey), expiresAt: bundle.expiresAt, signature: pair(bundle.signature) };
		const fields = [1, origin, bundle.caseKeyId, bundle.reportId, hl.fromBase64Url(convId), main, userId, role, key.publicKey, key.expiresAt];
		const root = await chat.directory.siteKey('moderation');
		hl.requireValid(bundle.signedBundle === pack([fields, key.signature]) && key.expiresAt > Date.now() && hl.hybridVerify(origin, 'case-key', fields, key.signature, root));
		return { key, seal: disclosureOperations(account, chat.conversations, root).sealEvidence, caseKeyId: bundle.caseKeyId };
	}

	async function appealRequest<T>(op: string, args: Record<string, string | number>, ticket?: string) {
		const [, , deviceId, , secret] = await account.keys();
		const expiresAt = Date.now() + 120000;
		const request = { ...args, userId, deviceId, expiresAt };
		const digest = hl.hashStructure(Object.entries(request).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
		const signature = pack(hl.hybridSign(origin, 'case-device', [userId, deviceId, op, expiresAt, digest], secret));
		return api<T>('heartlink/abuse-appeals/' + op, { ...request, signature, ...(ticket ? { appealTicket: ticket } : {}) }, signal);
	}

	async function loadAppealCase(appealId: string, ticket?: string) {
		const detail = await appealRequest<Appeal>('show', { appealId }, ticket);
		hl.requireValid(detail.appealId === appealId);
		const messages: Selectable[] = [];
		if (detail.outcome !== null) return { detail, messages };
		let after: string | null = null;
		for (;;) {
			const page: { items: Slot[]; after: string | null; hasMore: boolean } = await appealRequest('evidence', { appealId, ...(after ? { after } : {}) }, ticket);
			for (const item of page.items) {
				if (item.kind === 'message' && item.messageId && (!item.deleted || await account.store.readEvidence(item.messageId))) messages.push({ ...item, messageId: item.messageId });
			}
			if (!page.hasMore) break;
			hl.requireValid(page.after && BigInt(page.after) > BigInt(after ?? '0'));
			after = page.after;
		}
		return { detail, messages };
	}

	async function reportSelection(id: string, input: AbuseInput): Promise<Selection> {
		const raw = await api<RawMessage>('chat/messages/show', { messageId: id }, signal);
		hl.requireValid(raw.id === id && raw.convId === input.convId && !raw.toRoomId);
		const { message, wire, stamp, signer, siteKey, epoch, auth } = await chat.material(raw);
		hl.requireValid(wire[0][5] === 'message' && (id !== input.primaryMessageId || wire[0][7] === input.targetUserId));
		return { message, anchor: { deviceKey: signer.key, actorCertChain: signer.chain, authStateHash: auth, siteKey, dmUsers: [userId, input.targetUserId],
			epochAuthProof: [unpack(epoch.manifest), unpack(epoch.membershipAuth), signer.event], receiptHash: hl.computeReceiptHash(stamp) } };
	}

	async function appealSelection(appeal: Appeal, slot: Selectable, ticket?: string): Promise<Selection> {
		const e = await appealRequest<{ wire: string | null; stampBody: string; serverStamp: string; historicalAuth: string; messageId: string; convSeq: string;
			envelopes: entities.HeartlinkEnvelopesListResponse['items'] }>('evidence', { appealId: appeal.appealId, convSeq: slot.convSeq }, ticket);
		const message = e.wire ? { wire: e.wire, stampBody: e.stampBody, serverStamp: e.serverStamp } : await account.store.readEvidence(slot.messageId);
		hl.requireValid(message && e.messageId === slot.messageId && e.convSeq === slot.convSeq && message.stampBody === e.stampBody && message.serverStamp === e.serverStamp);
		const { wire, stamp } = readStamped(message);
		const siteKey = await chat.directory.siteKey('delivery');
		hl.requireValid(hl.verifyDeliveryStamp(origin, stamp, wire, siteKey) && stamp[0][2] === slot.messageId && String(stamp[0][3]) === slot.convSeq &&
			wire[0][5] === 'message' && hl.toBase64Url(wire[0][2]) === appeal.convId);
		const [chain, proof, key, auth] = unpack(e.historicalAuth) as readonly [readonly [hl.HybridPair, hl.Cbor, hl.Cbor], readonly [hl.EpochCommit, hl.Cbor, hl.Cbor], hl.HybridPair, Uint8Array];
		const [body, sig] = chain[2] as readonly [readonly hl.Cbor[], hl.HybridPair];
		const agent = body.length === 16;
		const [commit, membership, event] = proof;
		const [, value] = event as readonly [hl.Cbor, readonly hl.Cbor[]];
		hl.requireValid(hl.hybridVerify(origin, agent ? 'delegation' : 'device', body, sig, chain[0]) && hl.sameCbor(body[agent ? 6 : 4], key) &&
			hl.sameCbor(hl.hashStructure(commit), wire[0][4]) && hl.sameCbor(stamp[0][14], auth) &&
			hl.sameCbor(auth, hl.computeAuthStateHash(origin, wire[0][7], Number(value[1]), chain[0], wire[0][8], chain[2], wire[0][4], commit[0][7], stamp[0][13], Number(value[5]))));
		const peer = stamp[0][13].find(([id]) => id !== userId)?.[0];
		hl.requireValid(peer && hl.sameCbor(hl.computeDmConvId(origin, userId, peer), wire[0][2]));
		if (!await account.store.loadSecret('epoch:' + hl.toBase64Url(wire[0][4]))) {
			const envelope = e.envelopes.find(v => v.recipientId === userId && v.epoch === wire[0][3] && v.convId === appeal.convId);
			hl.requireValid(envelope);
			const [, rows] = membership as readonly [hl.Cbor, readonly (readonly hl.Cbor[])[]];
			await chat.conversations.acceptStampedEpoch(commit, rows, envelopeBytes(envelope));
		}
		return { message, anchor: { actorCertChain: chain, epochAuthProof: proof, authStateHash: auth, deviceKey: key, siteKey,
			dmUsers: [userId, peer], receiptHash: hl.computeReceiptHash(stamp) } };
	}

	return {
		async authenticateAppealSession(actor: string) {
			hl.requireValid(actor === userId);
			return appealRequest<entities.HeartlinkAbuseAppealsAuthResponse>('auth', {});
		},
		listAppeals: (ticket?: string) => appealRequest<entities.HeartlinkAbuseAppealsListResponse>('list', {}, ticket),
		loadAppealCase,
		async submitEncryptedAbuseReport(input: AbuseInput) {
			const { convId, targetUserId, primaryMessageId, statement } = input;
			const ids = [...new Set([primaryMessageId, ...input.contextMessageIds ?? []])];
			hl.requireValid(convId === hl.toBase64Url(hl.computeDmConvId(origin, userId, targetUserId)) && ids.length <= 5 && statement.length <= 8192);
			const [, , deviceId, , sk] = await account.keys();
			const expiresAt = Date.now() + 120000;
			const requestId = crypto.randomUUID();
			const common = { userId: targetUserId, convId, deviceId, encryptionVersion: 1, requestId, expiresAt };
			const signature = pack(hl.hybridSign(origin, 'case-device', [userId, deviceId, 'prepare', expiresAt, [targetUserId, convId, primaryMessageId, requestId]], sk));
			const bundle = await api<Bundle>('users/report-abuse', { ...common, operation: 'prepare', messageId: primaryMessageId, signature }, signal);
			const { key, seal, caseKeyId } = await keyFor(bundle, convId, primaryMessageId, 'reporter');
			const selections = await Promise.all(ids.map(id => reportSelection(id, input)));
			const sealed = await seal({ role: 'reporter', operation: 'report', round: 0, caseKeyId, reportId: bundle.reportId, convId: hl.fromBase64Url(convId),
				key, mainMessageId: primaryMessageId, requestId, statement, selections });
			return api<Submission>('users/report-abuse', { ...common, operation: 'submit', reportId: bundle.reportId, caseKeyId, ...sealed }, signal);
		},
		async submitSignedAppeal(input: AppealInput) {
			const { appealId, ticket, selectedMessageIds, statement } = input;
			const { detail, messages } = await loadAppealCase(appealId, ticket);
			hl.requireValid((detail.round === 1 || detail.round === 2) && statement.length <= 8192 && selectedMessageIds.length <= detail.remaining &&
				new Set(selectedMessageIds).size === selectedMessageIds.length && (input.expectedVersion === undefined || input.expectedVersion === detail.version));
			const { key, seal, caseKeyId } = await keyFor(detail, detail.convId, detail.mainMessageId, 'respondent');
			const selections = await Promise.all(selectedMessageIds.map(id => {
				const slot = messages.find(m => m.messageId === id);
				hl.requireValid(slot);
				return appealSelection(detail, slot, ticket);
			}));
			const requestId = crypto.randomUUID();
			const { chatEvidence, signature } = await seal({ role: 'respondent', operation: detail.round === 1 ? 'appeal' : 'supplement', round: detail.round,
				reportId: detail.reportId, caseKeyId, convId: hl.fromBase64Url(detail.convId), mainMessageId: detail.mainMessageId, key, selections, statement, requestId });
			return appealRequest<Submission>('submit', { appealId, caseKeyId, reportId: detail.reportId, requestId, convId: detail.convId, expectedVersion: detail.version,
				round: detail.round, chatEvidence, submissionSignature: signature }, ticket);
		},
	};
}
