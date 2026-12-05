/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_sync_slot')
@Index('idx_heartlink_sync_slot_sequence', ['userId', 'convId', 'convSeq'], { unique: true })
export class HeartlinkSyncSlot {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_sync_slot' })
	public userId: string;

	@PrimaryColumn('bigint', { primaryKeyConstraintName: 'pk_heartlink_sync_slot', transformer: decimalCounter })
	public position: string;

	@Column('text')
	public convId: string;

	@Column('bigint', { transformer: decimalCounter })
	public convSeq: string;
}
