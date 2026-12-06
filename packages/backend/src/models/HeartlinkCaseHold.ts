/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';
import { HeartlinkAbuseCase } from './HeartlinkAbuseCase.js';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_case_hold')
@Index('idx_heartlink_case_hold_conv_id_conv_seq_active', ['convId', 'convSeq', 'active'])
@ForeignKey(() => HeartlinkAbuseCase, ['reportId'], ['reportId'], { name: 'fk_heartlink_case_hold_reportid', onDelete: 'CASCADE' })
export class HeartlinkCaseHold {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_case_hold' })
	public reportId: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_case_hold' })
	public convId: string;

	@PrimaryColumn('bigint', { transformer: decimalCounter, primaryKeyConstraintName: 'pk_heartlink_case_hold' })
	public convSeq: string;

	@Column('text')
	public historicalAuth: string;

	@Column('text', { nullable: true })
	public messageId: string | null;

	@Column('text', { nullable: true })
	public deleteReceipt: string | null;

	@Column('text', { nullable: true })
	public deleteEventId: string | null;

	@Column('boolean', { default: true })
	public active: boolean;

	@Column('timestamptz', { nullable: true })
	public caseHoldUntil: Date | null;
}
