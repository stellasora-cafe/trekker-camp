/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource, In, LessThan } from 'typeorm';
import { hashStructure, toBase64Url } from '@trekker-camp/heartlink-crypto';
import { DI } from '@/di-symbols.js';
import { ChatService } from '@/core/ChatService.js';
import { HeartlinkBlob, HeartlinkCaseHold, HeartlinkConversation, HeartlinkDeliveryOutbox, HeartlinkMessageTombstone, HeartlinkPrunedSlot, HeartlinkSpentSend, MiChatMessage } from '@/models/_.js';

export function replayId(convId: string, deviceId: string, clientMsgId: string) {
	return toBase64Url(hashStructure(['spent-send', convId, deviceId, clientMsgId]));
}

export function chainId(convId: string, deviceId: string, epoch: number) {
	return toBase64Url(hashStructure(['spent-chain', convId, deviceId, epoch]));
}

@Injectable()
export class HeartlinkRetentionService {
	constructor(@Inject(DI.db) private db: DataSource, private chat: ChatService) {}

	// A worker retries this same queue after a crash. Consumers deduplicate by messageId.
	public async deliver(convId: string) {
		await this.db.transaction(async tx => {
			// Requests can be queued before a conversation has its first epoch.
			const pending = await tx.createQueryBuilder(HeartlinkDeliveryOutbox, 'item')
				.where('item.convId = :convId', { convId })
				.orderBy('item.convSeq', 'ASC').addOrderBy('item.messageId', 'ASC')
				.setLock('pessimistic_write').limit(100).getMany();
			for (const item of pending) {
				const message = await tx.findOneBy(MiChatMessage, { id: item.messageId });
				if (message?.wire || message?.kind === 'request') {
					if (message.toRoomId) await this.chat.publishEncryptedRoom(message);
					else await this.chat.publishDm(message);
				}
				await tx.delete(HeartlinkDeliveryOutbox, { messageId: item.messageId });
			}
		});
	}

	public async retryDeliveries() {
		const pending = await this.db.getRepository(HeartlinkDeliveryOutbox).createQueryBuilder('item')
			.select('item.convId', 'convId').distinct(true).limit(100).getRawMany<{ convId: string }>();
		for (const { convId } of pending) await this.deliver(convId);
	}

	public async purge(now = Date.now()) {
		const cutoff = String(now - 60 * 86400000);
		const candidates = this.db.getRepository(HeartlinkMessageTombstone).createQueryBuilder('t')
			.where('t.deletedAt <= :cutoff', { cutoff })
			.andWhere(qb => 'NOT EXISTS ' + qb.subQuery().select('1').from(HeartlinkCaseHold, 'h')
				.where('h.convId = t.convId AND h.active AND (h.convSeq = t.convSeq OR h.deleteEventId = t.deleteEventId OR h.convSeq IN ' +
					qb.subQuery().select('d.convSeq').from(MiChatMessage, 'd').where('d.id = t.deleteEventId').getQuery() + ')').getQuery())
			.orderBy('t.deletedAt', 'ASC').take(250);
		for (;;) {
			const batch = await candidates.getMany();
			if (!batch.length) return;
			for (const item of batch) {
				await this.db.transaction(async tx => {
					await tx.findOne(HeartlinkConversation, { where: { convId: item.convId }, lock: { mode: 'pessimistic_write' } });
					const tombstone = await tx.findOneBy(HeartlinkMessageTombstone, { messageId: item.messageId, deletedAt: LessThan(String(Number(cutoff) + 1)) });
					if (!tombstone) return;
					const messages = await tx.findBy(MiChatMessage, { id: In([item.messageId, item.deleteEventId]) });
					const held = await tx.existsBy(HeartlinkCaseHold, [
						{ convId: item.convId, active: true, convSeq: In([item.convSeq, ...messages.map(m => m.convSeq!)]) },
						{ convId: item.convId, active: true, deleteEventId: item.deleteEventId },
					]);
					if (held) return;
					for (const message of messages) {
						await tx.insert(HeartlinkSpentSend, { replayId: replayId(item.convId, message.senderDeviceId!, message.clientMsgId!),
							chainId: chainId(item.convId, message.senderDeviceId!, message.epoch!), senderCounter: message.senderCounter!, wireHash: message.wireHash! });
						await tx.insert(HeartlinkPrunedSlot, { convId: item.convId, convSeq: message.convSeq! });
					}
					await tx.update(HeartlinkBlob, { messageId: In([item.messageId, item.deleteEventId]) }, { uploadState: 'released', referenceExpiry: new Date(now) });
					await tx.delete(HeartlinkDeliveryOutbox, { messageId: In([item.messageId, item.deleteEventId]) });
					await tx.delete(MiChatMessage, { id: In([item.messageId, item.deleteEventId]) });
					await tx.delete(HeartlinkMessageTombstone, { messageId: item.messageId });
				});
			}
		}
	}
}
