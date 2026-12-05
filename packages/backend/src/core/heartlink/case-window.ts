/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computeReceiptHash, fromBase64Url, sameCbor, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { DeliveryStamp } from '@trekker-camp/heartlink-crypto';
import type { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { Between } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { HeartlinkConversationEpoch, HeartlinkMessageTombstone, MiChatMessage } from '@/models/_.js';
import type { HeartlinkConversation } from '@/models/_.js';
import { check, pack, tuple, unpack } from './protocol.js';

export interface CaseSlot {
	convSeq: string;
	kind: string;
	messageId: string | null;
	stampBody: string | null;
	serverStamp: string | null;
	fromUserId: string | null;
	serverCreatedAt: number | null;
	deletedAt: number | null;
	deleteEventId: string | null;
	epoch: number | null;
}

export async function caseWindow(tx: EntityManager, keys: HeartlinkKeyService, conv: HeartlinkConversation, main: MiChatMessage) {
	const center = BigInt(main.convSeq!);
	const last = BigInt(conv.nextConvSeq) - 1n;
	const low = center > 250n ? center - 250n : 1n;
	const high = center + 250n < last ? center + 250n : last;
	const where = { convId: conv.convId, convSeq: Between(String(low), String(high)) };
	const messages = await tx.find(MiChatMessage, { where, select: { convSeq: true, id: true, epoch: true, fromUserId: true,
		kind: true, stampBody: true, serverStamp: true, serverCreatedAt: true } });
	const tombstones = await tx.findBy(HeartlinkMessageTombstone, where);
	const epochs = await tx.findBy(HeartlinkConversationEpoch, where);
	const slots = new Map<string, CaseSlot>();
	for (const m of messages) slots.set(m.convSeq!, { convSeq: m.convSeq!, kind: m.kind!, messageId: m.id, stampBody: m.stampBody,
		serverStamp: m.serverStamp, fromUserId: m.fromUserId, serverCreatedAt: Number(m.serverCreatedAt), deletedAt: null, deleteEventId: null, epoch: m.epoch });
	for (const t of tombstones) {
		const signed = tuple(unpack(t.stampBody), 17);
		check(signed[11] instanceof Uint8Array && toBase64Url(signed[11]) === t.wireHash && pack(signed[10]) === t.frankingTag, 'material');
		slots.set(t.convSeq, { convSeq: t.convSeq, kind: 'message', messageId: t.messageId, stampBody: t.stampBody, serverStamp: t.serverStamp,
			fromUserId: t.fromUserId, serverCreatedAt: Number(t.serverCreatedAt), deletedAt: Number(t.deletedAt), deleteEventId: t.deleteEventId,
			epoch: slots.get(t.convSeq)?.epoch ?? null });
	}
	for (const e of epochs) {
		check(!slots.has(e.convSeq) && e.stampBody);
		const stamp = tuple(unpack(e.stampBody), 17);
		slots.set(e.convSeq, { convSeq: e.convSeq, kind: 'epoch', messageId: String(stamp[2]), stampBody: e.stampBody, serverStamp: e.serverStamp,
			fromUserId: e.actorId, serverCreatedAt: Number(stamp[8]), deletedAt: null, deleteEventId: null, epoch: e.epoch });
	}
	const receipts = new Map<string, DeliveryStamp>();

	function authenticate(slot: CaseSlot) {
		check(slot.stampBody && slot.serverStamp, 'material');
		const body = tuple(unpack(slot.stampBody), 17) as DeliveryStamp[0];
		const sig = unpack(slot.serverStamp) as DeliveryStamp[1];
		check(keys.verifyControl(body, sig) && body[0] === keys.origin && sameCbor(body[1], fromBase64Url(conv.convId)) &&
			String(body[3]) === slot.convSeq && body[2] === slot.messageId && body[4] === slot.kind && body[6] === slot.fromUserId && Number(body[8]) === slot.serverCreatedAt, 'material');
		receipts.set(slot.convSeq, [body, sig]);
	}

	const primary = slots.get(main.convSeq!);
	check(primary?.kind === 'message', 'material');
	authenticate(primary);
	const time = Number(primary.serverCreatedAt);
	check(time >= Date.now() - 30 * 86400000 && time <= Date.now());

	function side(step: bigint) {
		const found: CaseSlot[] = [];
		let ordinary = 0;
		for (let seq = center + step; seq > 0n && seq <= last; seq += step) {
			if (found.length === 250) return { found, reason: 'slot_limit' };
			const slot = slots.get(String(seq));
			if (!slot) {
				found.push({ convSeq: String(seq), kind: 'unavailable', messageId: null, stampBody: null, serverStamp: null,
					fromUserId: null, serverCreatedAt: null, deletedAt: null, deleteEventId: null, epoch: null });
				return { found, reason: 'pruned' };
			}
			authenticate(slot);
			if (Math.abs(slot.serverCreatedAt! - time) > 48 * 3600000) return { found, reason: 'time_limit' };
			found.push(slot);
			if (slot.kind === 'message' && ++ordinary === 50) return { found, reason: 'message_limit' };
		}
		return { found, reason: 'prefix_boundary' };
	}

	const before = side(-1n);
	const after = side(1n);
	const window = [...before.found.reverse(), primary, ...after.found];
	let previous: Uint8Array | null = null;
	for (const slot of window) {
		if (slot.kind === 'unavailable') { previous = null; continue; }
		const receipt = receipts.get(slot.convSeq)!;
		check(!previous || sameCbor(previous, receipt[0][15]), 'material');
		previous = computeReceiptHash(receipt);
		if (BigInt(slot.convSeq) === last) check(toBase64Url(previous) === conv.lastReceiptHash, 'material');
	}
	return { slots: window, stopReasons: [before.reason, after.reason] };
}
