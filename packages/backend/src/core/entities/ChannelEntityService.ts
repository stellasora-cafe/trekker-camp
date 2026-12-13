/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type {
	ChannelFavoritesRepository,
	ChannelFollowingsRepository, ChannelMutingRepository,
	ChannelsRepository,
	DriveFilesRepository,
	MiDriveFile,
	MiNote,
	NotesRepository,
} from '@/models/_.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiUser } from '@/models/User.js';
import type { MiChannel } from '@/models/Channel.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { MAX_CHANNEL_PINNED_NOTES } from '@/const.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';
import { NoteEntityService } from './NoteEntityService.js';

function getPinnedNoteIds(channel: MiChannel): string[] {
	// 上限の導入前に保存されたチャンネルでは、ピン留めされたノートの件数が上限を超えている場合がある。
	return [...new Set(channel.pinnedNoteIds.slice(0, MAX_CHANNEL_PINNED_NOTES))];
}

@Injectable()
export class ChannelEntityService {
	constructor(
		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,
		@Inject(DI.channelFollowingsRepository)
		private channelFollowingsRepository: ChannelFollowingsRepository,
		@Inject(DI.channelFavoritesRepository)
		private channelFavoritesRepository: ChannelFavoritesRepository,
		@Inject(DI.channelMutingRepository)
		private channelMutingRepository: ChannelMutingRepository,
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,
		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,
		private noteEntityService: NoteEntityService,
		private driveFileEntityService: DriveFileEntityService,
		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiChannel['id'] | MiChannel,
		me?: { id: MiUser['id'] } | null | undefined,
		detailed?: boolean,
		opts?: {
			bannerFiles?: Map<MiDriveFile['id'], MiDriveFile>;
			followings?: Set<MiChannel['id']>;
			favorites?: Set<MiChannel['id']>;
			muting?: Set<MiChannel['id']>;
			pinnedNotes?: Map<MiNote['id'], MiNote>;
		},
	): Promise<Packed<'Channel'>> {
		const channel = typeof src === 'object' ? src : await this.channelsRepository.findOneByOrFail({ id: src });

		let bannerFile: MiDriveFile | null = null;
		if (channel.bannerId) {
			bannerFile = opts?.bannerFiles?.get(channel.bannerId)
				?? await this.driveFilesRepository.findOneByOrFail({ id: channel.bannerId });
		}

		let isFollowing = false;
		let isFavorited = false;
		let isMuting = false;
		if (me) {
			isFollowing = opts?.followings?.has(channel.id) ?? await this.channelFollowingsRepository.exists({
				where: {
					followerId: me.id,
					followeeId: channel.id,
				},
			});

			isFavorited = opts?.favorites?.has(channel.id) ?? await this.channelFavoritesRepository.exists({
				where: {
					userId: me.id,
					channelId: channel.id,
				},
			});

			isMuting = opts?.muting?.has(channel.id) ?? await this.channelMutingRepository.exists({
				where: {
					userId: me.id,
					channelId: channel.id,
				},
			});
		}

		const pinnedNoteIds = getPinnedNoteIds(channel);
		let pinnedNotes: Packed<'Note'>[] | undefined;
		if (detailed) {
			const notesById = opts?.pinnedNotes ?? new Map(
				(pinnedNoteIds.length > 0 ? await this.notesRepository.findBy({ id: In(pinnedNoteIds) }) : [])
					.map(note => [note.id, note]),
			);
			const orderedNotes = pinnedNoteIds.map(id => notesById.get(id)).filter(note => note != null);
			pinnedNotes = await this.noteEntityService.packMany(orderedNotes, me);
		}

		return {
			id: channel.id,
			createdAt: this.idService.parse(channel.id).date.toISOString(),
			lastNotedAt: channel.lastNotedAt ? channel.lastNotedAt.toISOString() : null,
			name: channel.name,
			description: channel.description,
			userId: channel.userId,
			bannerUrl: bannerFile ? this.driveFileEntityService.getPublicUrl(bannerFile) : null,
			bannerId: channel.bannerId,
			pinnedNoteIds,
			color: channel.color,
			isArchived: channel.isArchived,
			usersCount: channel.usersCount,
			notesCount: channel.notesCount,
			isSensitive: channel.isSensitive,
			allowRenoteToExternal: channel.allowRenoteToExternal,

			...(me ? {
				isFollowing,
				isFavorited,
				isMuting,
				hasUnreadNote: false, // 後方互換性のため
			} : {}),

			...(pinnedNotes !== undefined ? { pinnedNotes } : {}),
		};
	}

	@bindThis
	public async packMany(
		src: MiChannel['id'][] | MiChannel[],
		me?: { id: MiUser['id'] } | null | undefined,
		detailed?: boolean,
		options?: { preserveOrder?: boolean },
	): Promise<Packed<'Channel'>[]> {
		// IDのみの要素がある場合、DBからオブジェクトを取得して補う
		const channels = src.filter(it => typeof it === 'object') as MiChannel[];
		const ids = src.filter(it => typeof it === 'string') as MiChannel['id'][];
		if (ids.length > 0) {
			const loaded = await this.channelsRepository.findBy({ id: In(ids) });
			if (options?.preserveOrder) {
				const byId = new Map(loaded.map(channel => [channel.id, channel]));
				for (const id of ids) {
					const channel = byId.get(id);
					if (channel) channels.push(channel);
				}
			} else {
				channels.push(...loaded);
			}
		}
		if (channels.length === 0) return [];
		if (!options?.preserveOrder) channels.sort((a, b) => a.id.localeCompare(b.id));

		const channelIds = me ? channels.map(channel => channel.id) : [];
		const bannerIds = [...new Set(channels.flatMap(channel => channel.bannerId ? [channel.bannerId] : []))];
		const pinnedNoteIds = detailed ? [...new Set(channels.flatMap(getPinnedNoteIds))] : [];
		const [banners, followed, favorited, muted, pinned] = await Promise.all([
			bannerIds.length > 0 ? this.driveFilesRepository.findBy({ id: In(bannerIds) }) : [],
			me ? this.channelFollowingsRepository.find({
				select: { followeeId: true },
				where: { followerId: me.id, followeeId: In(channelIds) },
			}) : [],
			me ? this.channelFavoritesRepository.find({
				select: { channelId: true },
				where: { userId: me.id, channelId: In(channelIds) },
			}) : [],
			me ? this.channelMutingRepository.find({
				select: { channelId: true },
				where: { userId: me.id, channelId: In(channelIds) },
			}) : [],
			pinnedNoteIds.length > 0 ? this.notesRepository.find({ where: { id: In(pinnedNoteIds) } }) : [],
		]);
		const bannerFiles = new Map(banners.map(file => [file.id, file]));
		const followings = new Set(followed.map(follow => follow.followeeId));
		const favorites = new Set(favorited.map(favorite => favorite.channelId));
		const muting = new Set(muted.map(mute => mute.channelId));
		const pinnedNotes = new Map(pinned.map(note => [note.id, note]));

		return Promise.all(channels.map(it => this.pack(it, me, detailed, {
			bannerFiles,
			followings,
			favorites,
			muting,
			pinnedNotes,
		})));
	}
}

