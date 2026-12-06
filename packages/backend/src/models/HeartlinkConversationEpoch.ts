/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_conversation_epoch')
@Index('idx_heartlink_epoch_op', ['convId', 'actorId', 'opId'], { unique: true })
export class HeartlinkConversationEpoch {
	@Column('text')
	public actorId: string;

	@Column('text')
	public opId: string;

	@Column('text')
	public requestHash: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_conversation_epoch' })
	public convId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_conversation_epoch' })
	public epoch: number;

	@Column('text')
	public parentHash: string;

	@Column('text')
	public commitHash: string;

	@Column('text')
	public manifest: string;

	@Column('text')
	public signatures: string;

	@Column('text')
	public membershipAuth: string;

	@Column('jsonb')
	public directoryRev: [string, number][];

	@Column('text')
	public accessHash: string;

	@Column('text')
	public envelopeRoot: string;

	@Column('bigint', { transformer: decimalCounter })
	public convSeq: string;

	@Column('text', { nullable: true })
	public stampBody: string | null;

	@Column('text', { nullable: true })
	public serverStamp: string | null;
}
