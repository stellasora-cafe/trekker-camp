/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { DriveFilesRepository, PagesRepository, PageLikesRepository } from '@/models/_.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/json-schema.js';
import type { } from '@/models/Blocking.js';
import type { MiUser } from '@/models/User.js';
import type { MiPage } from '@/models/Page.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { MAX_PAGE_BLOCK_DEPTH, MAX_PAGE_BLOCKS } from '@/const.js';
import { UserEntityService } from './UserEntityService.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';

@Injectable()
export class PageEntityService {
	constructor(
		@Inject(DI.pagesRepository)
		private pagesRepository: PagesRepository,

		@Inject(DI.pageLikesRepository)
		private pageLikesRepository: PageLikesRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		private userEntityService: UserEntityService,
		private driveFileEntityService: DriveFileEntityService,
		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiPage['id'] | MiPage,
		me?: { id: MiUser['id'] } | null | undefined,
		hint?: {
			packedUser?: Packed<'UserLite'>;
			isLiked?: boolean;
		},
	): Promise<Packed<'Page'>> {
		const meId = me ? me.id : null;
		const page = typeof src === 'object' ? src : await this.pagesRepository.findOneByOrFail({ id: src });

		// 上限導入前に保存されたものがあるため、ここでも制限する
		const attachedFileIds = new Set<MiDriveFile['id']>();
		let visitedBlocks = 0;
		let truncated = false;
		const legacyInputs: any[] = [];
		const walk = (xs: unknown, depth: number) => {
			if (!Array.isArray(xs) || xs.length === 0) return;
			if (depth > MAX_PAGE_BLOCK_DEPTH) {
				truncated = true;
				return;
			}
			for (const x of xs) {
				if (visitedBlocks >= MAX_PAGE_BLOCKS) {
					truncated = true;
					return;
				}
				visitedBlocks++;
				if (x == null || typeof x !== 'object') continue;

				if (x.type === 'image' && typeof x.fileId === 'string') {
					attachedFileIds.add(x.fileId);
				}

				if (x.type === 'input' && (x.inputType === 'text' || x.inputType === 'number')) {
					legacyInputs.push(x);
				}

				walk(x.children, depth + 1);
			}
		};
		walk(page.content, 1);

		// 後方互換性のため。途中で打ち切った場合は、応答と保存されている本文を揃えるため変換しない
		if (legacyInputs.length > 0 && !truncated) {
			for (const x of legacyInputs) {
				if (x.inputType === 'text') {
					x.type = 'textInput';
				}
				if (x.inputType === 'number') {
					x.type = 'numberInput';
					if (x.default) x.default = parseInt(x.default, 10);
				}
			}
			this.pagesRepository.update(page.id, {
				content: page.content,
			});
		}

		const attachedFiles = attachedFileIds.size > 0
			? this.driveFilesRepository.findBy({
				id: In([...attachedFileIds]),
				userId: page.userId,
			}).then(files => {
				const order = new Map([...attachedFileIds].map((id, i) => [id, i]));
				return files.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
			})
			: Promise.resolve([]);

		return await awaitAll({
			id: page.id,
			createdAt: this.idService.parse(page.id).date.toISOString(),
			updatedAt: page.updatedAt.toISOString(),
			userId: page.userId,
			user: hint?.packedUser ?? this.userEntityService.pack(page.user ?? page.userId, me), // { schema: 'UserDetailed' } すると無限ループするので注意
			content: page.content,
			variables: page.variables,
			title: page.title,
			name: page.name,
			summary: page.summary,
			hideTitleWhenPinned: page.hideTitleWhenPinned,
			alignCenter: page.alignCenter,
			font: page.font,
			script: page.script,
			eyeCatchingImageId: page.eyeCatchingImageId,
			eyeCatchingImage: page.eyeCatchingImageId ? await this.driveFileEntityService.pack(page.eyeCatchingImageId) : null,
			attachedFiles: attachedFiles.then(files => files.length > 0 ? this.driveFileEntityService.packMany(files) : []),
			likedCount: page.likedCount,
			isLiked: meId ? hint?.isLiked ?? this.pageLikesRepository.exists({ where: { pageId: page.id, userId: meId } }) : undefined,
		});
	}

	@bindThis
	public async packMany(
		pages: MiPage[],
		me?: { id: MiUser['id'] } | null | undefined,
	) {
		if (pages.length === 0) return [];
		const users = new Map<MiUser['id'], MiUser | MiUser['id']>();
		for (const page of pages) {
			if (page.user || !users.has(page.userId)) users.set(page.userId, page.user ?? page.userId);
		}
		const [packedUsers, likes] = await Promise.all([
			this.userEntityService.packMany([...users.values()], me),
			me ? this.pageLikesRepository.find({
				select: { pageId: true },
				where: { userId: me.id, pageId: In(pages.map(page => page.id)) },
			}) : [],
		]);
		const packedById = new Map(packedUsers.map(user => [user.id, user]));
		const likedIds = new Set(likes.map(like => like.pageId));
		return Promise.all(pages.map(page => this.pack(page, me, {
			packedUser: packedById.get(page.userId),
			isLiked: likedIds.has(page.id),
		})));
	}
}
