/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as hl from '@trekker-camp/heartlink-crypto';
import { pack } from './account-keys.js';
import { readStamped } from './conversations.js';
import type { AccountKeys } from './account-keys.js';
import type { Conversations, StampedMessage } from './conversations.js';

export interface Selection {
	message: StampedMessage;
	anchor: hl.OpeningAnchor;
	files?: Uint8Array[];
	peerReceipt?: hl.PeerVerification;
	peerDevice?: hl.PeerDevice;
}

interface CaseSubmission {
	role: 'reporter' | 'respondent';
	operation: 'report' | 'appeal' | 'supplement';
	caseKeyId: string;
	reportId: string;
	convId: Uint8Array;
	mainMessageId: string;
	round: number;
	requestId: string;
	statement: string;
	selections: Selection[];
	key: { publicKey: Uint8Array; expiresAt: number; signature: hl.HybridPair };
}

export function disclosureOperations(account: AccountKeys, conversations: Conversations, moderationRoot?: hl.HybridPair) {
	const { origin, userId } = account;

	async function selectiveOpening(selection: Selection) {
		const { wire, stamp } = readStamped(selection.message);
		const { key } = await conversations.epoch(hl.toBase64Url(wire[0][4]));
		hl.requireValid(selection.anchor.dmUsers.includes(userId));
		if (selection.peerReceipt) {
			const peer = selection.peerDevice;
			const receipt = selection.peerReceipt;
			hl.requireValid(peer && hl.sameCbor(receipt.slice(0, 3), [peer.userId, peer.deviceId, peer.directoryRev]) &&
				hl.verifyPeerVerifiedReceipt(origin, wire, stamp, selection.anchor, peer, receipt[3]));
		}
		return hl.createSelectiveOpening(origin, key, wire, stamp, selection.anchor, selection.files, selection.peerReceipt);
	}

	return {
		selectiveOpening,
		async peerVerified(selection: Selection, peer: hl.PeerDevice) {
			const { wire, stamp } = readStamped(selection.message);
			const { key } = await conversations.epoch(hl.toBase64Url(wire[0][4]));
			const [, , deviceId, pk, sk] = await account.keys();
			hl.requireValid(peer.userId === userId && peer.deviceId === deviceId && hl.sameCbor(pk, peer.publicKey));
			return [userId, deviceId, peer.directoryRev, await hl.signPeerVerifiedReceipt(origin, key, wire, stamp, selection.anchor, peer, sk)] as const;
		},
		async sealEvidence(input: CaseSubmission) {
			const { key, caseKeyId, reportId, convId, mainMessageId, role, operation, round, requestId } = input;
			hl.requireValid(moderationRoot && key.expiresAt > Date.now());
			const binding = [1, origin, caseKeyId, reportId, convId, mainMessageId, userId, role];
			hl.requireValid(hl.hybridVerify(origin, 'case-key', [...binding, key.publicKey, key.expiresAt], key.signature, moderationRoot));
			hl.requireValid((role === 'reporter') === (operation === 'report'));
			hl.requireValid(input.selections.length <= (role === 'reporter' ? 5 : 40) && (input.selections.length > 0 || role === 'respondent'));
			const openings = await Promise.all(input.selections.map(selectiveOpening));
			hl.requireValid(openings.every(o => hl.sameCbor(o[0][0][2], convId)) && new Set(openings.map(o => o[1][2])).size === openings.length);
			if (role === 'reporter') hl.requireValid(openings.some(o => o[1][2] === mainMessageId && o[1][6] !== userId));
			const ctx = [...binding, operation, round, requestId];
			const secret = hl.randomBytes(32);
			try {
				const envelope = await hl.wrapKey(origin, key.publicKey, secret, ['case-key', ctx]);
				const body = await hl.seal(secret, origin, ['case-evidence', ctx], hl.encodeCbor([input.statement, openings]));
				const [, , deviceId, , dk] = await account.keys();
				const chatEvidence = [envelope, body] as const;
				return { chatEvidence: pack(chatEvidence), deviceId, signature: pack(hl.hybridSign(origin, 'case-submit', [ctx, hl.hashStructure(chatEvidence)], dk)) };
			} finally {
				secret.fill(0);
			}
		},
	};
}
