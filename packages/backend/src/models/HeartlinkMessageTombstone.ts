/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_message_tombstone')
@Index('idx_heartlink_message_tombstone_conv_id_conv_seq', ['convId', 'convSeq'], { unique: true })
@Index('idx_heartlink_message_tombstone_deleted_at', ['deletedAt'])
export class HeartlinkMessageTombstone {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_message_tombstone' })
	public messageId: string;

	@Column('text')
	public convId: string;

	@Column('bigint', { transformer: decimalCounter })
	public convSeq: string;

	@Column('text')
	public fromUserId: string;

	@Column('bigint', { transformer: decimalCounter })
	public serverCreatedAt: string;

	@Column('bigint', { transformer: decimalCounter })
	public deletedAt: string;

	@Column('text')
	public wireHash: string;

	@Column('text')
	public frankingTag: string;

	@Column('text')
	public stampBody: string;

	@Column('text')
	public serverStamp: string;

	@Column('text')
	public deleteEventId: string;
}
