/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, Scope } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import type { JsonObject } from '@/misc/json-value.js';
import { ChatService } from '@/core/ChatService.js';
import Channel, { type ChannelRequest } from '../channel.js';
import { REQUEST } from '@nestjs/core';
import type { ChatRoomsRepository } from '@/models/_.js';

@Injectable({ scope: Scope.TRANSIENT })
export class ChatRoomChannel extends Channel {
	public readonly chName = 'chatRoom';
	public static shouldShare = false;
	public static requireCredential = true as const;
	public static kind = 'read:chat';
	private roomId: string;

	constructor(
		@Inject(REQUEST)
		request: ChannelRequest,

		@Inject(DI.chatRoomsRepository)
		private chatRoomsRepository: ChatRoomsRepository,

		private chatService: ChatService,
	) {
		super(request);
	}

	@bindThis
	public async init(params: JsonObject): Promise<boolean> {
		if (typeof params.roomId !== 'string') return false;
		if (!this.user) return false;

		this.roomId = params.roomId;

		const room = await this.chatRoomsRepository.findOneBy({
			id: this.roomId,
		});

		if (room == null || room.terminatedAt || (this.connection.token && room.protocolVersion === 1)) return false;
		if (!(await this.chatService.hasPermissionToViewRoomTimeline(this.user.id, room))) return false;

		this.subscriber.on(`chatRoomStream:${this.roomId}`, this.onEvent);

		return true;
	}

	@bindThis
	private async onEvent(data: GlobalEvents['chatRoom']['payload']) {
		const room = await this.chatRoomsRepository.findOneBy({ id: this.roomId });
		if (!room || room.terminatedAt || !await this.chatService.hasPermissionToViewRoomTimeline(this.user!.id, room)) {
			this.dispose();
			return;
		}
		if (data.type === 'accessChanged' && this.connection.token) return;
		if (data.type === 'message' && !await this.chatService.canReadRoomMessage(this.user!.id, data.body.id)) return;
		if (this.connection.token && data.type === 'message' && data.body.encryptionVersion === 1) return;
		this.send(data.type, data.body);
	}

	@bindThis
	public async onMessage(type: string, body: any) {
		switch (type) {
			case 'read':
				if (this.roomId && !this.connection.token) {
					const room = await this.chatRoomsRepository.findOneBy({ id: this.roomId });
					if (!room || room.terminatedAt || !await this.chatService.isRoomMember(room, this.user!.id)) return;
					await this.chatService.readRoomChatMessage(this.user!.id, this.roomId);
				}
				break;
		}
	}

	@bindThis
	public dispose() {
		this.subscriber.off(`chatRoomStream:${this.roomId}`, this.onEvent);
	}
}
