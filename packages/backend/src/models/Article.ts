/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { id } from './util/id.js';
import { MiNote } from './Note.js';
import type { NoteArticle } from './Note.js';
import { MiUser } from './User.js';

@Entity('article')
@Index('IDX_article_author', ['userId', 'id'])
@Index('IDX_article_post', ['postId'], { unique: true })
export class MiArticle {
	@PrimaryColumn(id())
	public id: string;

	@Column(id())
	public userId: string;

	@ManyToOne(() => MiUser, { onDelete: 'CASCADE' })
	@JoinColumn({ foreignKeyConstraintName: 'FK_article_author' })
	public user: MiUser;

	// Only the optional launch post belongs to this discussion. Other shares stand alone.
	@Column({ ...id(), nullable: true })
	public postId: string | null;

	@ManyToOne(() => MiNote, { onDelete: 'SET NULL' })
	@JoinColumn({ foreignKeyConstraintName: 'FK_article_post' })
	public post: MiNote | null;

	@Column('varchar', { length: 32 })
	public visibility: MiNote['visibility'];

	@Column('varchar', { length: 512, nullable: true })
	public cw: string | null;

	@Column('jsonb')
	public article: NoteArticle;

	@Column('text')
	public text: string;

	@Column('text', { select: false })
	public articleBody: string;

	@Column({ ...id(), array: true })
	public fileIds: string[];

	@Column({ ...id(), array: true })
	public mentions: string[];

	@Column('varchar', { length: 128, array: true })
	public tags: string[];

	@Column('varchar', { length: 128, array: true })
	public emojis: string[];

	@Column('varchar', { length: 256, array: true })
	public attachedFileTypes: string[];

	@Column('integer', { default: 0 })
	public revision: number;

	@Column('timestamp with time zone', { nullable: true })
	public editedAt: Date | null;

	// Reuse the audience, user and attachment packing rules without creating a timeline note.
	public toNote(): MiNote {
		return new MiNote({
			id: this.id, userId: this.userId, user: this.user, userHost: null,
			text: this.text, article: this.article, articleBody: this.articleBody,
			visibility: this.visibility, cw: this.cw, localOnly: true, visibleUserIds: [],
			fileIds: this.fileIds, attachedFileTypes: this.attachedFileTypes,
			mentions: this.mentions, tags: this.tags, emojis: this.emojis,
			editedAt: this.editedAt, revision: this.revision,
			replyId: null, renoteId: null, replyUserId: null, reactionAcceptance: null,
			reactions: {}, reactionAndUserPairCache: [], renoteCount: 0, repliesCount: 0, clippedCount: 0,
		});
	}
}
