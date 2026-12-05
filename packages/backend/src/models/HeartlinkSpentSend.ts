/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_spent_send')
@Index('idx_heartlink_spent_send_chain', ['chainId', 'senderCounter'])
export class HeartlinkSpentSend {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_spent_send' })
	public replayId: string;

	@Column('text')
	public chainId: string;

	@Column('bigint', { transformer: decimalCounter })
	public senderCounter: string;

	@Column('text')
	public wireHash: string;
}
