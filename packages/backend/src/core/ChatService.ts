/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { Brackets, IsNull } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { ApiError } from '@/server/api/error.js';
import { check, errors, lockUsers } from '@/core/heartlink/protocol.js';
import { QueueService } from '@/core/QueueService.js';
import { IdService } from '@/core/IdService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { ChatEntityService, isPendingRoomInvitation } from '@/core/entities/ChatEntityService.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { PushNotificationService } from '@/core/PushNotificationService.js';
import { bindThis } from '@/decorators.js';
import type { ChatApprovalsRepository, ChatMessagesRepository, ChatRoomInvitationsRepository, ChatRoomMembershipsRepository, ChatRoomsRepository, MiDriveFile, MiUser, MutingsRepository, UsersRepository } from '@/models/_.js';
import { UserBlockingService } from '@/core/UserBlockingService.js';
import { QueryService } from '@/core/QueryService.js';
import { RoleService } from '@/core/RoleService.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import { MiChatMessage } from '@/models/ChatMessage.js';
import { MiChatRoom } from '@/models/ChatRoom.js';
import { MiChatRoomMembership } from '@/models/ChatRoomMembership.js';
import { MiChatRoomInvitation } from '@/models/ChatRoomInvitation.js';
import { HeartlinkDeliveryOutbox } from '@/models/HeartlinkDeliveryOutbox.js';
import { HeartlinkConversation } from '@/models/HeartlinkConversation.js';
import { NotificationService } from '@/core/NotificationService.js';
import { ModerationLogService } from '@/core/ModerationLogService.js';

import { visibleRoomMessage } from './heartlink/room-access.js';
import { encryptRoomTextAtRest, findRoomTextMatches, MAX_STORED_ROOM_TEXT_LENGTH } from './heartlink/room-at-rest.js';

export const MAX_ROOM_MEMBERS = 50;
@Injectable()
export class ChatService {
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.chatMessagesRepository)
		private chatMessagesRepository: ChatMessagesRepository,

		@Inject(DI.chatApprovalsRepository)
		private chatApprovalsRepository: ChatApprovalsRepository,

		@Inject(DI.chatRoomsRepository)
		private chatRoomsRepository: ChatRoomsRepository,

		@Inject(DI.chatRoomInvitationsRepository)
		private chatRoomInvitationsRepository: ChatRoomInvitationsRepository,

		@Inject(DI.chatRoomMembershipsRepository)
		private chatRoomMembershipsRepository: ChatRoomMembershipsRepository,

		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		private userEntityService: UserEntityService,
		private chatEntityService: ChatEntityService,
		private idService: IdService,
		private globalEventService: GlobalEventService,
		private apRendererService: ApRendererService,
		private queueService: QueueService,
		private pushNotificationService: PushNotificationService,
		private notificationService: NotificationService,
		private userBlockingService: UserBlockingService,
		private queryService: QueryService,
		private roleService: RoleService,
		private userFollowingService: UserFollowingService,
		private moderationLogService: ModerationLogService,
	) {
	}

	@bindThis
	public async getChatAvailability(userId: MiUser['id']): Promise<{ read: boolean; write: boolean; }> {
		const policies = await this.roleService.getUserPolicies(userId);

		switch (policies.chatAvailability) {
			case 'available':
				return {
					read: true,
					write: true,
				};
			case 'readonly':
				return {
					read: true,
					write: false,
				};
			case 'unavailable':
				return {
					read: false,
					write: false,
				};
			default:
				throw new Error('invalid chat availability (unreachable)');
		}
	}

	/** getChatAvailabilityの糖衣。主にAPI呼び出し時に走らせて、権限的に問題ない場合はそのまま続行する */
	@bindThis
	public async checkChatAvailability(userId: MiUser['id'], permission: 'read' | 'write') {
		const policy = await this.getChatAvailability(userId);
		if (policy[permission] === false) {
			throw new ApiError(errors.denied);
		}
	}

	@bindThis
	public async checkDmPermission(fromUser: { id: string }, toUser: MiUser) {
		await this.checkChatAvailability(fromUser.id, 'write');
		if (toUser.host !== null || toUser.isSuspended || toUser.isDeleted) throw new ApiError(errors.denied);
		if (fromUser.id === toUser.id) {
			throw new ApiError(errors.denied);
		}

		// An unanswered request permits exactly the reverse direction. It grants no
		// lasting permission until a reply has actually been committed.
		if (toUser.chatScope !== 'everyone' &&
			!await this.chatApprovalsRepository.existsBy({ userId: toUser.id, otherId: fromUser.id }) &&
			!await this.chatMessagesRepository.existsBy({ fromUserId: toUser.id, toUserId: fromUser.id, encryptionVersion: 0, kind: 'request' })) {
			if (toUser.chatScope === 'none') {
				throw new ApiError(errors.denied);
			} else if (toUser.chatScope === 'followers') {
				const isFollower = await this.userFollowingService.isFollowing(fromUser.id, toUser.id);
				if (!isFollower) {
					throw new ApiError(errors.denied);
				}
			} else if (toUser.chatScope === 'following') {
				const isFollowing = await this.userFollowingService.isFollowing(toUser.id, fromUser.id);
				if (!isFollowing) {
					throw new ApiError(errors.denied);
				}
			} else if (toUser.chatScope === 'mutual') {
				const isMutual = await this.userFollowingService.isMutual(fromUser.id, toUser.id);
				if (!isMutual) {
					throw new ApiError(errors.denied);
				}
			}
		}

		if (!(await this.getChatAvailability(toUser.id)).write) {
			throw new ApiError(errors.denied);
		}

		const blocked = await Promise.all([
			this.userBlockingService.checkBlocked(toUser.id, fromUser.id),
			this.userBlockingService.checkBlocked(fromUser.id, toUser.id),
		]);
		if (blocked.some(Boolean)) {
			throw new ApiError(errors.denied);
		}
	}

	@bindThis
	public async createMessageToRoom(
		fromUser: { id: MiUser['id'] },
		room: MiChatRoom,
		params: {
			text?: string | null;
			file?: MiDriveFile | null;
		},
	): Promise<MiChatMessage> {
		await this.checkChatAvailability(fromUser.id, 'write');
		check(room.protocolVersion === 0 && !room.terminatedAt && !room.isArchived, 'denied');
		check(await this.isRoomMember(room, fromUser.id), 'denied');

		const rawText = params.text?.trim() ? params.text : null;
		const file = params.file ?? null;
		check(rawText != null || file != null);

		const origin = new URL(this.config.url).origin;
		const storedText = encryptRoomTextAtRest(origin, room.id, rawText);
		if (storedText != null && storedText.length > MAX_STORED_ROOM_TEXT_LENGTH) {
			throw new ApiError(errors.invalid);
		}

		const id = this.idService.gen();
		const inserted = await this.chatMessagesRepository.save(this.chatMessagesRepository.create({
			id,
			fromUserId: fromUser.id,
			toUserId: null,
			toRoomId: room.id,
			text: storedText,
			fileId: file?.id ?? null,
			reads: [fromUser.id],
			reactions: [],
			encryptionVersion: 0,
		}));

		const packed = await this.chatEntityService.packMessageLiteForRoom(inserted);
		this.globalEventService.publishChatRoomStream(room.id, 'message', packed);

		const members = await this.chatRoomMembershipsRepository.findBy({ roomId: room.id });
		for (const member of [...members, { userId: room.ownerId, isMuted: false }]) {
			if (member.userId === fromUser.id) continue;
			await this.redisClient.pipeline()
				.set(`newRoomChatMessageExists:${member.userId}:${room.id}`, inserted.id)
				.sadd(`newChatMessagesExists:${member.userId}`, `room:${room.id}`)
				.exec();
			const detailed = await this.chatEntityService.packMessageDetailed(inserted, { id: member.userId });
			this.globalEventService.publishMainStream(member.userId, 'newChatMessage', detailed);
		}

		return inserted;
	}

	@bindThis
	public async reactToRoomMessage(me: { id: MiUser['id'] }, message: MiChatMessage, reaction: string): Promise<void> {
		await this.checkChatAvailability(me.id, 'write');
		check(message.toRoomId != null && message.encryptionVersion === 0, 'upgrade');
		check(await this.canReadRoomMessage(me.id, message.id), 'denied');
		const clean = reaction.trim();
		check(clean.length > 0 && clean.length <= 256 && !clean.includes('/'));

		const entry = `${me.id}/${clean}`;
		const result = await this.chatMessagesRepository.createQueryBuilder()
			.update()
			.set({ reactions: () => 'array_append("reactions", CAST(:entry AS varchar))' })
			.where({ id: message.id, encryptionVersion: 0 })
			.andWhere('NOT (:entry = ANY("reactions"))', { entry })
			.execute();
		if (!result.affected) return;

		const packedUser = await this.userEntityService.pack(me.id);
		this.globalEventService.publishChatRoomStream(message.toRoomId, 'react', {
			messageId: message.id,
			reaction: clean,
			user: packedUser,
		});
	}

	@bindThis
	public async unreactToRoomMessage(me: { id: MiUser['id'] }, message: MiChatMessage, reaction: string): Promise<void> {
		await this.checkChatAvailability(me.id, 'write');
		check(message.toRoomId != null && message.encryptionVersion === 0, 'upgrade');
		check(await this.canReadRoomMessage(me.id, message.id), 'denied');
		const clean = reaction.trim();
		check(clean.length > 0 && clean.length <= 256 && !clean.includes('/'));

		const entry = `${me.id}/${clean}`;
		const result = await this.chatMessagesRepository.createQueryBuilder()
			.update()
			.set({ reactions: () => 'array_remove("reactions", CAST(:entry AS varchar))' })
			.where({ id: message.id, encryptionVersion: 0 })
			.andWhere('(:entry = ANY("reactions"))', { entry })
			.execute();
		if (!result.affected) return;

		const packedUser = await this.userEntityService.pack(me.id);
		this.globalEventService.publishChatRoomStream(message.toRoomId, 'unreact', {
			messageId: message.id,
			reaction: clean,
			user: packedUser,
		});
	}

	@bindThis
	public async publishEncryptedRoom(message: MiChatMessage) {
		const room = await this.chatRoomsRepository.findOneBy({ id: message.toRoomId! });
		if (!room || room.terminatedAt) return;
		const packed = await this.chatEntityService.packMessageLiteForRoom(message);
		this.globalEventService.publishChatRoomStream(room.id, 'message', packed);
		if (message.kind !== 'message') return;
		const members = await this.chatRoomMembershipsRepository.findBy({ roomId: room.id });
		for (const member of [...members, { userId: room.ownerId, historyFloor: 1, isMuted: false }]) {
			if (member.userId === message.fromUserId || member.historyFloor > message.epoch!) continue;
			await this.redisClient.pipeline().set(`newRoomChatMessageExists:${member.userId}:${room.id}`, message.id)
				.sadd(`newChatMessagesExists:${member.userId}`, `room:${room.id}`).exec();
			const detailed = await this.chatEntityService.packMessageDetailed(message, { id: member.userId });
			this.globalEventService.publishMainStream(member.userId, 'newChatMessage', detailed);
			if (!member.isMuted) await this.pushNotificationService.pushNotification(member.userId, 'heartlinkWake', undefined);
		}
	}

	@bindThis
	public async publishDm(inserted: MiChatMessage) {
		const fromUser = { id: inserted.fromUserId };
		const toUser = { id: inserted.toUserId! };
		const packedMessage = await this.chatEntityService.packMessageLiteFor1on1(inserted);
		const visible = inserted.kind === 'message' || inserted.kind === 'request';
		const notify = visible && !await this.mutingsRepository.existsBy({ muterId: toUser.id, muteeId: fromUser.id });
		if (notify) {
			const detailed = await this.chatEntityService.packMessageDetailed(inserted, toUser);
			const unread = this.redisClient.multi()
				.set(`newUserChatMessageExists:${toUser.id}:${fromUser.id}`, inserted.id)
				.sadd(`newChatMessagesExists:${toUser.id}`, `user:${fromUser.id}`);
			if (inserted.kind === 'request') unread.sadd(`unreadDmRequests:${toUser.id}:${fromUser.id}`, inserted.id);
			await unread.exec();
			// An open conversation can immediately acknowledge the channel message.
			this.globalEventService.publishMainStream(toUser.id, 'newChatMessage', detailed);
		}
		this.globalEventService.publishChatUserStream(fromUser.id, toUser.id, 'message', packedMessage);
		this.globalEventService.publishChatUserStream(toUser.id, fromUser.id, 'message', packedMessage);
		if (visible || inserted.kind === 'delete') this.globalEventService.publishMainStream(fromUser.id, 'chatHistoryChanged', { userId: toUser.id });
		if (inserted.kind === 'delete') this.globalEventService.publishMainStream(toUser.id, 'chatHistoryChanged', { userId: fromUser.id });
		if (notify) await this.pushNotificationService.pushNotification(toUser.id, 'heartlinkWake', undefined);
	}

	@bindThis
	public async readUserChatMessage(
		readerId: MiUser['id'],
		senderId: MiUser['id'],
	): Promise<void> {
		const redisPipeline = this.redisClient.multi();
		redisPipeline.del(`newUserChatMessageExists:${readerId}:${senderId}`, `unreadDmRequests:${readerId}:${senderId}`);
		redisPipeline.srem(`newChatMessagesExists:${readerId}`, `user:${senderId}`);
		redisPipeline.scard(`newChatMessagesExists:${readerId}`);
		const cleared = await redisPipeline.exec();
		if (Number(cleared?.[1]?.[1]) > 0) {
			this.globalEventService.publishMainStream(readerId, 'chatHistoryChanged', { userId: senderId, hasUnread: Number(cleared?.[2]?.[1]) > 0 });
		}
	}

	@bindThis
	public async readRoomChatMessage(
		readerId: MiUser['id'],
		roomId: MiChatRoom['id'],
	): Promise<void> {
		const redisPipeline = this.redisClient.pipeline();
		redisPipeline.del(`newRoomChatMessageExists:${readerId}:${roomId}`);
		redisPipeline.srem(`newChatMessagesExists:${readerId}`, `room:${roomId}`);
		await redisPipeline.exec();
	}

	@bindThis
	public async readAllChatMessages(
		readerId: MiUser['id'],
	): Promise<void> {
		const redisPipeline = this.redisClient.pipeline();
		const key = `newChatMessagesExists:${readerId}`;
		for (const entry of await this.redisClient.smembers(key)) {
			const [type, id] = entry.split(':');
			if (type === 'user') redisPipeline.del(`newUserChatMessageExists:${readerId}:${id}`, `unreadDmRequests:${readerId}:${id}`);
			if (type === 'room') redisPipeline.del(`newRoomChatMessageExists:${readerId}:${id}`);
			redisPipeline.srem(key, entry);
		}
		await redisPipeline.exec();
	}

	@bindThis
	public findMessageById(messageId: MiChatMessage['id']) {
		return this.chatMessagesRepository.findOneBy({ id: messageId });
	}

	@bindThis
	public findMyMessageById(userId: MiUser['id'], messageId: MiChatMessage['id']) {
		return this.chatMessagesRepository.findOneBy({ id: messageId, fromUserId: userId });
	}

	@bindThis
	public async hasPermissionToViewRoomTimeline(meId: MiUser['id'], room: MiChatRoom) {
		if (room.terminatedAt) return false;
		if (room.protocolVersion === 1) return this.isRoomMember(room, meId);
		if (await this.isRoomMember(room, meId)) {
			return true;
		} else {
			const iAmModerator = await this.roleService.isModerator({ id: meId });
			if (iAmModerator) {
				return true;
			}

			return false;
		}
	}

	@bindThis
	public async canReadRoomMessage(viewer: string, messageId: string) {
		return this.chatMessagesRepository.createQueryBuilder('message').where('message.id = :messageId', { messageId })
			.andWhere(visibleRoomMessage, { viewer }).getExists();
	}

	@bindThis
	public async deleteMessage(message: MiChatMessage) {
		if (message.encryptionVersion !== 0) throw new ApiError(errors.upgrade);
		const peer = message.toUserId;
		if (peer && message.kind === 'request') {
			await this.chatMessagesRepository.manager.transaction(async tx => {
				await lockUsers(tx, [message.fromUserId, peer]);
				await tx.delete(HeartlinkDeliveryOutbox, { messageId: message.id });
				await tx.delete(MiChatMessage, message.id);
			});
			// A newer message may already have replaced the withdrawn unread marker.
			const remaining = await this.redisClient.eval(`
				redis.call('srem', KEYS[3], ARGV[1])
				if redis.call('get', KEYS[1]) == ARGV[1] then
					local other = redis.call('srandmember', KEYS[3])
					if other then
						redis.call('set', KEYS[1], other)
					else
						redis.call('del', KEYS[1])
						redis.call('srem', KEYS[2], ARGV[2])
					end
				end
				return redis.call('scard', KEYS[2])
			`, 3, `newUserChatMessageExists:${peer}:${message.fromUserId}`, `newChatMessagesExists:${peer}`, `unreadDmRequests:${peer}:${message.fromUserId}`, message.id, `user:${message.fromUserId}`);
			this.globalEventService.publishMainStream(message.fromUserId, 'chatHistoryChanged', { userId: peer });
			this.globalEventService.publishMainStream(peer, 'chatHistoryChanged', { userId: message.fromUserId, hasUnread: Number(remaining) > 0 });
		} else {
			await this.chatMessagesRepository.delete(message.id);
		}

		if (message.toUserId) {
			const [fromUser, toUser] = await Promise.all([
				this.usersRepository.findOneByOrFail({ id: message.fromUserId }),
				this.usersRepository.findOneByOrFail({ id: message.toUserId }),
			]);

			if (this.userEntityService.isLocalUser(fromUser)) this.globalEventService.publishChatUserStream(message.fromUserId, message.toUserId, 'deleted', message.id);
			if (this.userEntityService.isLocalUser(toUser)) this.globalEventService.publishChatUserStream(message.toUserId, message.fromUserId, 'deleted', message.id);

			if (this.userEntityService.isLocalUser(fromUser) && this.userEntityService.isRemoteUser(toUser)) {
				//const activity = this.apRendererService.addContext(this.apRendererService.renderDelete(this.apRendererService.renderTombstone(`${this.config.url}/notes/${message.id}`), fromUser));
				//this.queueService.deliver(fromUser, activity, toUser.inbox);
			}
		} else if (message.toRoomId) {
			this.globalEventService.publishChatRoomStream(message.toRoomId, 'deleted', message.id);
		}
	}

	@bindThis
	public async userTimeline(meId: MiUser['id'], otherId: MiUser['id'], limit: number, sinceId?: MiChatMessage['id'] | null, untilId?: MiChatMessage['id'] | null, legacyOnly = false) {
		const query = this.queryService.makePaginationQuery(this.chatMessagesRepository.createQueryBuilder('message'), sinceId, untilId)
			.andWhere(new Brackets(qb => {
				qb
					.where(new Brackets(qb => {
						qb
							.where('message.fromUserId = :meId')
							.andWhere('message.toUserId = :otherId');
					}))
					.orWhere(new Brackets(qb => {
						qb
							.where('message.fromUserId = :otherId')
							.andWhere('message.toUserId = :meId');
					}));
			}))
			.setParameter('meId', meId)
			.setParameter('otherId', otherId);

		if (legacyOnly) query.andWhere('message.encryptionVersion = 0');
		const messages = await query.take(limit).getMany();

		return messages;
	}

	@bindThis
	public async roomTimeline(viewer: string, roomId: MiChatRoom['id'], limit: number, sinceId?: MiChatMessage['id'] | null, untilId?: MiChatMessage['id'] | null, legacyOnly = false) {
		const query = this.queryService.makePaginationQuery(this.chatMessagesRepository.createQueryBuilder('message'), sinceId, untilId)
			.andWhere('message.toRoomId = :roomId', { roomId })
			.andWhere(visibleRoomMessage, { viewer })
			.andWhere(legacyOnly ? 'message.encryptionVersion = 0' : 'TRUE')
			.leftJoinAndSelect('message.file', 'file')
			.leftJoinAndSelect('message.fromUser', 'fromUser');

		const messages = await query.take(limit).getMany();

		return messages;
	}

	@bindThis
	public async userHistory(meId: MiUser['id'], limit: number, legacyOnly = false, requests?: boolean, untilId?: string): Promise<MiChatMessage[]> {
		const query = this.chatMessagesRepository.createQueryBuilder('message');
		const muted = this.mutingsRepository.createQueryBuilder('muting').select('muting.muteeId')
			.where('muting.muterId = :meId').getQuery();
		// Classify the latest visible message per peer, so a request cannot also appear
		// in regular history because of an older message, or vice versa.
		const latest = query.subQuery().select('MAX(dm.id)').from(MiChatMessage, 'dm')
			.where('(dm.fromUserId = :meId OR dm.toUserId = :meId)')
			.andWhere('dm.toUserId IS NOT NULL AND dm.toRoomId IS NULL')
			.andWhere("(dm.encryptionVersion = 0 OR (dm.kind = 'message' AND dm.wire IS NOT NULL))")
			.groupBy('CASE WHEN dm.fromUserId = :meId THEN dm.toUserId ELSE dm.fromUserId END');
		if (legacyOnly) latest.andWhere('dm.encryptionVersion = 0');
		query.where('message.id IN ' + latest.getQuery(), { meId })
			.andWhere('message.fromUserId NOT IN (' + muted + ')')
			.andWhere('message.toUserId NOT IN (' + muted + ')');
		if (requests != null) {
			const accepted = query.subQuery().select('1').from(HeartlinkConversation, 'conv')
				.where('((conv.userA = :meId AND conv.userB = message.fromUserId) OR (conv.userB = :meId AND conv.userA = message.fromUserId))')
				.andWhere('conv.nextConvSeq > conv.currentEpoch + 1').getQuery();
			const pending = "(message.toUserId = :meId AND message.encryptionVersion = 0 AND COALESCE(message.kind, '') = 'request' AND NOT EXISTS " + accepted + ')';
			query.andWhere(requests ? pending : 'NOT ' + pending);
		}
		if (untilId) query.andWhere('message.id < :untilId', { untilId });
		return query.orderBy('message.id', 'DESC').limit(limit).getMany();
	}

	@bindThis
	public async roomHistory(meId: MiUser['id'], limit: number, legacyOnly = false): Promise<MiChatMessage[]> {
		// TODO: 一回のクエリにまとめられるかも
		const [memberRoomIds, ownedRoomIds] = await Promise.all([
			this.chatRoomMembershipsRepository.findBy({
				userId: meId,
			}).then(xs => xs.map(x => x.roomId)),
			this.chatRoomsRepository.findBy({
				ownerId: meId,
			}).then(xs => xs.map(x => x.id)),
		]);

		const roomIds = memberRoomIds.concat(ownedRoomIds);

		if (memberRoomIds.length === 0 && ownedRoomIds.length === 0) {
			return [];
		}

		const history: MiChatMessage[] = [];

		for (let i = 0; i < limit; i++) {
			const found = history.map(m => m.toRoomId!);

			const query = this.chatMessagesRepository.createQueryBuilder('message')
				.orderBy('message.id', 'DESC')
				.where('message.toRoomId IN (:...roomIds)', { roomIds })
				.andWhere(visibleRoomMessage, { viewer: meId })
				.andWhere(legacyOnly ? 'message.encryptionVersion = 0' : 'TRUE')
				.andWhere("(message.encryptionVersion = 0 OR (message.kind = 'message' AND message.wire IS NOT NULL))");

			if (found.length > 0) {
				query.andWhere('message.toRoomId NOT IN (:...found)', { found: found });
			}

			const message = await query.limit(1).getOne();

			if (message) {
				history.push(message);
			} else {
				break;
			}
		}

		return history;
	}

	@bindThis
	public async getUserReadStateMap(userId: MiUser['id'], otherIds: MiUser['id'][]) {
		const readStateMap: Record<MiUser['id'], boolean> = {};

		const redisPipeline = this.redisClient.pipeline();

		for (const otherId of otherIds) {
			redisPipeline.get(`newUserChatMessageExists:${userId}:${otherId}`);
		}

		const markers = await redisPipeline.exec();
		if (markers == null) throw new Error('redis error');

		for (let i = 0; i < otherIds.length; i++) {
			const marker = markers[i][1];
			readStateMap[otherIds[i]] = marker == null;
		}

		return readStateMap;
	}

	@bindThis
	public async getRoomReadStateMap(userId: MiUser['id'], roomIds: MiChatRoom['id'][]) {
		const readStateMap: Record<MiChatRoom['id'], boolean> = {};

		const redisPipeline = this.redisClient.pipeline();

		for (const roomId of roomIds) {
			redisPipeline.get(`newRoomChatMessageExists:${userId}:${roomId}`);
		}

		const markers = await redisPipeline.exec();
		if (markers == null) throw new Error('redis error');

		for (let i = 0; i < roomIds.length; i++) {
			const marker = markers[i][1];
			readStateMap[roomIds[i]] = marker == null;
		}

		return readStateMap;
	}

	@bindThis
	public async hasUnreadMessages(userId: MiUser['id']) {
		const card = await this.redisClient.scard(`newChatMessagesExists:${userId}`);
		return card > 0;
	}

	@bindThis
	public async createRoom(owner: MiUser, params: Partial<{
		name: string;
		description: string;
	}>) {
		const room = {
			id: this.idService.gen(),
			name: params.name,
			description: params.description,
			ownerId: owner.id,
		} satisfies Partial<MiChatRoom>;

		const created = await this.chatRoomsRepository.insertOne(room);

		return created;
	}

	@bindThis
	public async hasPermissionToViewRoomInfo(meId: MiUser['id'], room: MiChatRoom) {
		if (room.ownerId === meId && !room.terminatedAt) {
			return true;
		}

		if (room.terminatedAt) return false;
		if (await this.isRoomMember(room, meId)) {
			return true;
		}

		if (isPendingRoomInvitation(await this.chatRoomInvitationsRepository.findOneBy({ roomId: room.id, userId: meId }))) {
			return true;
		}

		if (room.protocolVersion === 1) return false;
		if (await this.roleService.isModerator({ id: meId })) {
			return true;
		}

		return false;
	}

	@bindThis
	public async hasPermissionToDeleteRoom(meId: MiUser['id'], room: MiChatRoom) {
		if (room.ownerId === meId) {
			return true;
		}

		const iAmModerator = await this.roleService.isModerator({ id: meId });
		if (iAmModerator) {
			return true;
		}

		return false;
	}

	@bindThis
	public async deleteRoom(room: MiChatRoom, deleter?: MiUser) {
		const memberships = (await this.chatRoomMembershipsRepository.findBy({ roomId: room.id })).map(m => ({
			userId: m.userId,
		})).concat({ // ownerはmembershipレコードを作らないため
			userId: room.ownerId,
		});

		// 未読フラグ削除
		const redisPipeline = this.redisClient.pipeline();
		for (const membership of memberships) {
			redisPipeline.del(`newRoomChatMessageExists:${membership.userId}:${room.id}`);
			redisPipeline.srem(`newChatMessagesExists:${membership.userId}`, `room:${room.id}`);
		}
		await redisPipeline.exec();

		const deleted = await this.chatRoomsRepository.delete({ id: room.id, protocolVersion: 0 });
		check(deleted.affected === 1, 'conflict');

		if (deleter) {
			const deleterIsModerator = await this.roleService.isModerator(deleter);

			if (deleterIsModerator) {
				this.moderationLogService.log(deleter, 'deleteChatRoom', {
					roomId: room.id,
					room: room,
				});
			}
		}
	}

	@bindThis
	public async findMyRoomById(ownerId: MiUser['id'], roomId: MiChatRoom['id']) {
		return this.chatRoomsRepository.findOneBy({ id: roomId, ownerId: ownerId, terminatedAt: IsNull() });
	}

	@bindThis
	public async findRoomById(roomId: MiChatRoom['id']) {
		return this.chatRoomsRepository.findOne({
			where: { id: roomId, terminatedAt: IsNull() },
			relations: { owner: true },
		});
	}

	@bindThis
	public async isRoomMember(room: MiChatRoom, userId: MiUser['id']) {
		if (room.ownerId === userId) return true;
		const membership = await this.chatRoomMembershipsRepository.findOneBy({ roomId: room.id, userId });
		return membership != null;
	}

	@bindThis
	public async checkRoomInvitationBlocks(inviterId: string, inviteeId: string) {
		const [blocked, blocking] = await Promise.all([
			this.userBlockingService.checkBlocked(inviteeId, inviterId),
			this.userBlockingService.checkBlocked(inviterId, inviteeId),
		]);
		check(!blocked && !blocking, 'denied');
	}

	@bindThis
	public notifyRoomInvitation(inviterId: string, invitation: MiChatRoomInvitation) {
		this.notificationService.createNotification(invitation.userId, 'chatRoomInvitationReceived', { invitationId: invitation.id }, inviterId);
	}

	@bindThis
	public async createRoomInvitation(inviterId: MiUser['id'], roomId: MiChatRoom['id'], inviteeId: MiUser['id']) {
		if (inviterId === inviteeId) {
			throw new ApiError(errors.denied);
		}

		const room = await this.chatRoomsRepository.findOneByOrFail({ id: roomId, ownerId: inviterId });

		check(!await this.isRoomMember(room, inviteeId), 'conflict');

		const existingInvitation = await this.chatRoomInvitationsRepository.findOneBy({ roomId, userId: inviteeId });
		check(!existingInvitation, 'conflict');

		const membershipsCount = await this.chatRoomMembershipsRepository.countBy({ roomId });
		check(membershipsCount < MAX_ROOM_MEMBERS, 'conflict');

		await this.checkRoomInvitationBlocks(inviterId, inviteeId);

		const invitation = {
			id: this.idService.gen(),
			roomId: room.id,
			userId: inviteeId,
		} satisfies Partial<MiChatRoomInvitation>;

		const created = await this.chatRoomInvitationsRepository.insertOne(invitation);

		this.notifyRoomInvitation(inviterId, created);

		return created;
	}

	@bindThis
	public async getSentRoomInvitationsWithPagination(roomId: MiChatRoom['id'], limit: number, sinceId?: MiChatRoomInvitation['id'] | null, untilId?: MiChatRoomInvitation['id'] | null) {
		const query = this.queryService.makePaginationQuery(this.chatRoomInvitationsRepository.createQueryBuilder('invitation'), sinceId, untilId)
			.andWhere('invitation.roomId = :roomId', { roomId })
			.andWhere('invitation.ignored = FALSE AND invitation.consumedAt IS NULL AND (invitation.expiresAt IS NULL OR invitation.expiresAt > CURRENT_TIMESTAMP)');

		const invitations = await query.take(limit).getMany();

		return invitations;
	}

	@bindThis
	public async getOwnedRoomsWithPagination(ownerId: MiUser['id'], limit: number, sinceId?: MiChatRoom['id'] | null, untilId?: MiChatRoom['id'] | null) {
		const query = this.queryService.makePaginationQuery(this.chatRoomsRepository.createQueryBuilder('room'), sinceId, untilId)
			.andWhere('room.ownerId = :ownerId AND room.terminatedAt IS NULL', { ownerId });

		const rooms = await query.take(limit).getMany();

		return rooms;
	}

	@bindThis
	public async getReceivedRoomInvitationsWithPagination(userId: MiUser['id'], limit: number, sinceId?: MiChatRoomInvitation['id'] | null, untilId?: MiChatRoomInvitation['id'] | null) {
		const query = this.queryService.makePaginationQuery(this.chatRoomInvitationsRepository.createQueryBuilder('invitation'), sinceId, untilId)
			.andWhere('invitation.userId = :userId', { userId })
			.andWhere('invitation.ignored = FALSE AND invitation.consumedAt IS NULL AND (invitation.expiresAt IS NULL OR invitation.expiresAt > CURRENT_TIMESTAMP)');

		const invitations = await query.take(limit).getMany();

		return invitations;
	}

	@bindThis
	public async joinToRoom(userId: MiUser['id'], roomId: MiChatRoom['id']) {
		await this.chatRoomsRepository.manager.transaction(async tx => {
			const room = await tx.findOne(MiChatRoom, { where: { id: roomId }, lock: { mode: 'pessimistic_write' } });
			check(room?.protocolVersion === 0, 'conflict');
			const invitation = await tx.findOneBy(MiChatRoomInvitation, { roomId, userId, ignored: false });
			check(invitation, 'denied');
			const membershipsCount = await tx.countBy(MiChatRoomMembership, { roomId });
			check(membershipsCount < MAX_ROOM_MEMBERS, 'conflict');

			const membership = {
				id: this.idService.gen(),
				roomId: roomId,
				userId: userId,
			} satisfies Partial<MiChatRoomMembership>;

			await tx.insert(MiChatRoomMembership, membership);
			await tx.delete(MiChatRoomInvitation, invitation.id);
		});
	}

	@bindThis
	public async ignoreRoomInvitation(userId: MiUser['id'], roomId: MiChatRoom['id']) {
		await this.chatRoomInvitationsRepository.update({ roomId, userId, consumedAt: IsNull() }, { ignored: true });
	}

	@bindThis
	public async leaveRoom(userId: MiUser['id'], roomId: MiChatRoom['id']) {
		await this.chatRoomsRepository.manager.transaction(async tx => {
			const room = await tx.findOne(MiChatRoom, { where: { id: roomId }, lock: { mode: 'pessimistic_write' } });
			check(room?.protocolVersion === 0, 'conflict');
			await tx.delete(MiChatRoomMembership, { roomId, userId });
		});

		// 未読フラグを消す (「既読にする」というわけでもないのでreadメソッドは使わないでおく)
		const redisPipeline = this.redisClient.pipeline();
		redisPipeline.del(`newRoomChatMessageExists:${userId}:${roomId}`);
		redisPipeline.srem(`newChatMessagesExists:${userId}`, `room:${roomId}`);
		await redisPipeline.exec();
	}

	@bindThis
	public async muteRoom(userId: MiUser['id'], roomId: MiChatRoom['id'], mute: boolean) {
		const result = await this.chatRoomMembershipsRepository.createQueryBuilder().update().set({ isMuted: mute })
			.where('"roomId" = :roomId AND "userId" = :userId AND EXISTS (SELECT 1 FROM chat_room WHERE id = :roomId AND "terminatedAt" IS NULL)', { roomId, userId }).execute();
		check(result.affected, 'denied');
	}

	@bindThis
	public async updateRoom(room: MiChatRoom, params: {
		name?: string;
		description?: string;
	}): Promise<MiChatRoom> {
		return this.chatRoomsRepository.createQueryBuilder().update()
			.set(params)
			.where('id = :id AND "protocolVersion" = 0', { id: room.id })
			.returning('*')
			.execute()
			.then((response) => {
				return response.raw[0];
			});
	}

	@bindThis
	public async getRoomMembershipsWithPagination(roomId: MiChatRoom['id'], limit: number, sinceId?: MiChatRoomMembership['id'] | null, untilId?: MiChatRoomMembership['id'] | null) {
		const query = this.queryService.makePaginationQuery(this.chatRoomMembershipsRepository.createQueryBuilder('membership'), sinceId, untilId)
			.andWhere('membership.roomId = :roomId', { roomId });

		const memberships = await query.take(limit).getMany();

		return memberships;
	}

	@bindThis
	public async searchMessages(meId: MiUser['id'], query: string, limit: number, params: {
		userId?: MiUser['id'] | null;
		roomId?: MiChatRoom['id'] | null;
	}) {
		const q = this.chatMessagesRepository.createQueryBuilder('message');

		if (params.userId) {
			q.andWhere(new Brackets(qb => {
				qb
					.where(new Brackets(qb => {
						qb
							.where('message.fromUserId = :meId')
							.andWhere('message.toUserId = :otherId');
					}))
					.orWhere(new Brackets(qb => {
						qb
							.where('message.fromUserId = :otherId')
							.andWhere('message.toUserId = :meId');
					}));
			}))
				.setParameter('meId', meId)
				.setParameter('otherId', params.userId);
		} else if (params.roomId) {
			q.where('message.toRoomId = :roomId', { roomId: params.roomId });
		} else {
			const membershipsQuery = this.chatRoomMembershipsRepository.createQueryBuilder('membership')
				.select('membership.roomId')
				.where('membership.userId = :meId', { meId: meId });

			const ownedRoomsQuery = this.chatRoomsRepository.createQueryBuilder('room')
				.select('room.id')
				.where('room.ownerId = :meId', { meId });

			q.andWhere(new Brackets(qb => {
				qb
					.where('message.fromUserId = :meId')
					.orWhere('message.toUserId = :meId')
					.orWhere(`message.toRoomId IN (${membershipsQuery.getQuery()})`)
					.orWhere(`message.toRoomId IN (${ownedRoomsQuery.getQuery()})`);
			}));

			q.setParameters(membershipsQuery.getParameters());
			q.setParameters(ownedRoomsQuery.getParameters());
		}

		q.andWhere('message.encryptionVersion = 0').andWhere('(message.toRoomId IS NULL OR ' + visibleRoomMessage + ')', { viewer: meId });

		const needle = query.toLowerCase();
		// Search visible v0 text in bounded batches, including older rows and searches across rooms.
		// Hydrate only the matches, rechecking membership and history floors in the final query.
		const origin = new URL(this.config.url).origin;
		const matches: string[] = [];
		const batchSize = 500;
		const scan = q.clone().select(['message.id', 'message.toRoomId', 'message.kind', 'message.text'])
			.andWhere('message.text IS NOT NULL')
			.orderBy('message.id', 'DESC').take(batchSize);
		let before: string | undefined;
		while (matches.length < limit) {
			const batch = scan.clone();
			if (before != null) batch.andWhere('message.id < :before', { before });
			const rows = await batch.getMany();
			matches.push(...findRoomTextMatches(origin, rows, needle, limit - matches.length));
			if (rows.length < batchSize) break;
			before = rows[rows.length - 1].id;
		}
		if (matches.length === 0) return [];
		q.andWhere('message.id IN (:...matches)', { matches });

		return q.leftJoinAndSelect('message.file', 'file')
			.leftJoinAndSelect('message.fromUser', 'fromUser')
			.leftJoinAndSelect('message.toUser', 'toUser')
			.leftJoinAndSelect('message.toRoom', 'toRoom')
			.leftJoinAndSelect('toRoom.owner', 'toRoomOwner')
			.orderBy('message.id', 'DESC').take(limit).getMany();
	}

	@bindThis
	public async getMyMemberships(userId: MiUser['id'], limit: number, sinceId?: MiChatRoomMembership['id'] | null, untilId?: MiChatRoomMembership['id'] | null) {
		const query = this.queryService.makePaginationQuery(this.chatRoomMembershipsRepository.createQueryBuilder('membership'), sinceId, untilId)
			.innerJoin('membership.room', 'room', 'room.terminatedAt IS NULL')
			.andWhere('membership.userId = :userId', { userId });

		const memberships = await query.take(limit).getMany();

		return memberships;
	}
}
