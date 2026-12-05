/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_conversation')
@Index('idx_heartlink_conversation_user_a_user_b', ['userA', 'userB'], { unique: true })
@Index('idx_heartlink_conversation_room_id', ['roomId'], { unique: true })
@Index('idx_heartlink_conversation_user_b', ['userB'])
export class HeartlinkConversation {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_conversation' })
	public convId: string;

	@Column('text', { nullable: true })
	public userA: string | null;

	@Column('text', { nullable: true })
	public userB: string | null;

	@Column('text', { nullable: true })
	public roomId: string | null;

	@Column('integer', { default: 1 })
	public minVersion: number;

	@Column('text')
	public headHash: string;

	@Column('integer')
	public currentEpoch: number;

	@Column('integer')
	public accessRev: number;

	@Column('bigint', { transformer: decimalCounter, default: 1 })
	public nextConvSeq: string;

	@Column('text')
	public lastReceiptHash: string;

	@Column('bigint', { transformer: decimalCounter, default: 0 })
	public lastCreatedAt: string;

	@Column('boolean', { default: false })
	public pendingRekey: boolean;
}
