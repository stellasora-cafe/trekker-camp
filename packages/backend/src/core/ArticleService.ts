/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isDeepStrictEqual } from 'node:util';
import * as mfm from 'mfm-js';
import type { EntityManager } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import { DataSource, IsNull, Not } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/Meta.js';
import type { MiUser } from '@/models/User.js';
import { MiArticle } from '@/models/Article.js';
import { MiNote } from '@/models/Note.js';
import { MiNoteDraft } from '@/models/NoteDraft.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { articleConflict, articleDraftConflict } from '@/misc/note-article.js';
import { CacheService } from '@/core/CacheService.js';
import { QueryService } from '@/core/QueryService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { bindThis } from '@/decorators.js';

type Viewer = Pick<MiUser, 'id'> | null;

@Injectable()
export class ArticleService {
	constructor(
		@Inject(DI.db) private db: DataSource,
		@Inject(DI.config) private config: Config,
		@Inject(DI.meta) private meta: MiMeta,
		private cacheService: CacheService,
		private queryService: QueryService,
		private globalEventService: GlobalEventService,
		private noteEntityService: NoteEntityService,
	) {}

	private readable(me: Viewer) {
		const query = this.db.getRepository(MiArticle).createQueryBuilder('article')
			.innerJoinAndSelect('article.user', 'author')
			.where('author.isSuspended = false AND author.isDeleted = false');
		if (!me) {
			query.andWhere('author.requireSigninToViewContents = false');
			if (this.meta.ugcVisibilityForVisitor === 'none') query.andWhere('1 = 0');
		}
		return query;
	}

	@bindThis
	public async show(id: string, me: Viewer, withBody: boolean) {
		const query = this.readable(me).andWhere('article.id = :id', { id });
		if (withBody) query.addSelect('article.articleBody');
		const article = await query.getOne();
		if (!article || (me && (await this.cacheService.userBlockedCache.fetch(me.id)).has(article.userId))) return null;
		const note = article.toNote();
		if (!await this.noteEntityService.isVisibleForMe(note, me?.id ?? null)) return null;
		const packed = await this.noteEntityService.pack(note, me, { detail: false });
		if (!packed.article || packed.isHidden) return null;
		if (withBody) {
			packed.article.body = article.articleBody;
			if (article.postId) {
				const post = await this.db.getRepository(MiNote).findOneBy({ id: article.postId, userId: article.userId });
				if (post && this.containsLink(post, article.id) && !(await this.noteEntityService.pack(post, me, { detail: false })).isHidden) {
					packed.article.discussionId = post.id;
				}
			}
		}
		return packed;
	}

	@bindThis
	public async list(userId: string, me: Viewer, sinceId: string | null, untilId: string | null, limit: number, withFiles: boolean) {
		const query = this.queryService.makePaginationQuery(this.readable(me), sinceId, untilId)
			.andWhere('article.userId = :userId', { userId });
		if (withFiles) query.andWhere('cardinality(article.fileIds) > 0');
		if (!me) {
			query.andWhere("article.visibility IN ('public', 'home')");
		} else if (me.id !== userId && !Object.hasOwn(await this.cacheService.userFollowingsCache.fetch(me.id), userId)) {
			query.andWhere("(article.visibility IN ('public', 'home') OR :meId = ANY(article.mentions))", { meId: me.id });
		}
		const articles = await query.limit(limit).getMany();
		const packed = await this.noteEntityService.packMany(articles.map(a => a.toNote()), me, { detail: false });
		return packed.filter(entry => entry.article && !entry.isHidden);
	}

	@bindThis
	public async publish(prepared: MiNote, body: string, draftId?: string, draftRevision?: number) {
		const { sourceId, sourceRevision, title, coverId, length } = prepared.article!;
		const { userId, visibility, cw, fileIds, tags, emojis, attachedFileTypes } = prepared;
		const fields = {
			userId, visibility, cw, fileIds, tags, emojis, attachedFileTypes, mentions: prepared.mentions ?? [],
			article: { title, coverId, length }, text: prepared.text!, articleBody: body,
		};
		const id = sourceId ?? prepared.id;
		const result = await this.db.transaction(async manager => {
			if (draftId) {
				const draft = await manager.findOne(MiNoteDraft, {
					select: { id: true, articleRevision: true, article: true },
					where: { id: draftId, userId, article: Not(IsNull()), isActuallyScheduled: false },
					lock: { mode: 'pessimistic_write' },
				});
				if (!draft) throw new IdentifiableError('54068aef-3c44-4595-8942-b5762c5eb67b', 'Article draft unavailable');
				if (draftRevision !== draft.articleRevision || draft.article?.sourceId !== sourceId || draft.article?.sourceRevision !== sourceRevision) {
					throw new IdentifiableError(articleDraftConflict.id, articleDraftConflict.message);
				}
				await manager.delete(MiNoteDraft, { id: draftId, userId });
			}

			if (sourceId != null) {
				const current = await manager.createQueryBuilder(MiArticle, 'article').addSelect('article.articleBody')
					.where({ id, userId }).setLock('pessimistic_write').getOne();
				if (!current || current.revision !== sourceRevision) throw new IdentifiableError(articleConflict.id, articleConflict.message);
				// Saving a draft without content changes must not start an empty discussion.
				if (current.articleBody === body && current.article.title === title && current.article.coverId === coverId &&
					current.visibility === visibility && current.cw === cw && isDeepStrictEqual(current.fileIds, fileIds)) {
					return { article: await manager.findOneByOrFail(MiArticle, { id }), discussion: null };
				}
				const editedAt = new Date();
				await manager.update(MiArticle, { id }, { ...fields, revision: current.revision + 1, editedAt });
				if (current.postId) {
					const post = await manager.findOne(MiNote, { where: { id: current.postId, userId }, lock: { mode: 'pessimistic_write' } });
					if (post && this.containsLink(post, id)) {
						await manager.update(MiNote, { id: post.id }, { revision: post.revision + 1, editedAt, repliesCount: 0 });
						return { article: await manager.findOneByOrFail(MiArticle, { id }), discussion: post };
					}
					await manager.update(MiArticle, { id }, { postId: null });
				}
			} else {
				await manager.insert(MiArticle, { id, ...fields });
			}
			return { article: await manager.findOneByOrFail(MiArticle, { id }), discussion: null };
		});
		const { discussion } = result;
		if (discussion) this.globalEventService.publishNoteStream(discussion, 'edited', { revision: discussion.revision + 1 });
		return result.article.toNote();
	}

	private containsLink(note: MiNote, id: string) {
		const url = `${this.config.url}/articles/read/${id}`;
		if (!note.text?.includes(url)) return false;
		return mfm.extract(mfm.parse(note.text), node => {
			if (node.type !== 'url' && (node.type !== 'link' || node.props.silent)) return false;
			return node.props.url.split(/[?#]/, 1)[0].replace(/\/$/, '') === url;
		}).length > 0;
	}

	@bindThis
	public async attachLaunchPost(manager: EntityManager, post: MiNote, articleId: string) {
		if (!post.replyId && this.containsLink(post, articleId)) {
			await manager.update(MiArticle, { id: articleId, userId: post.userId, postId: IsNull() }, { postId: post.id });
		}
	}

	@bindThis
	public async detachRemovedLink(manager: EntityManager, original: MiNote, prepared: MiNote) {
		if (!original.text?.includes(`${this.config.url}/articles/read/`)) return;
		// Lock the publication before the note, just as in publish().
		const article = await manager.findOne(MiArticle, {
			select: { id: true }, where: { userId: prepared.userId, postId: original.id }, lock: { mode: 'pessimistic_write' },
		});
		if (article && !this.containsLink(prepared, article.id)) {
			await manager.update(MiArticle, { id: article.id }, { postId: null });
		}
	}
}
