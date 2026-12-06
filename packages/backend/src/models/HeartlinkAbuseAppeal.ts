/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';
import { HeartlinkAbuseCase } from './HeartlinkAbuseCase.js';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_abuse_appeal')
@Index('idx_heartlink_abuse_appeal_report_id', ['reportId'], { unique: true })
@Index('idx_heartlink_abuse_appeal_purge', ['state', 'purgedAt', 'caseHoldUntil'])
@ForeignKey(() => HeartlinkAbuseCase, ['reportId'], ['reportId'], { name: 'fk_heartlink_abuse_appeal_reportid', onDelete: 'CASCADE' })
export class HeartlinkAbuseAppeal {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_appeal' })
	public appealId: string;

	@Column('text')
	public reportId: string;

	@Column('text')
	public convId: string;

	@Column('text')
	public respondentSubject: string;

	@Column('text')
	public mainMessageId: string;

	@Column('jsonb')
	public accusedConvSeqs: unknown;

	@Column('bigint', { transformer: decimalCounter })
	public allowedMinSeq: string;

	@Column('bigint', { transformer: decimalCounter })
	public allowedMaxSeq: string;

	@Column('jsonb')
	public stopReasons: unknown;

	@Column('integer')
	public maxItems: number;

	@Column('timestamptz', { nullable: true })
	public deadlineAt: Date | null;

	@Column('integer')
	public round: number;

	@Column('text')
	public state: string;

	@Column('text', { nullable: true })
	public outcome: string | null;

	@Column('timestamptz', { nullable: true })
	public noticeAt: Date | null;

	@Column('timestamptz', { nullable: true })
	public resolvedAt: Date | null;

	@Column('text')
	public openingHead: string;

	@Column('text')
	public noticePolicy: string;

	@Column('integer')
	public usedQuota: number;

	@Column('text')
	public caseKeyId: string;

	@Column('timestamptz', { nullable: true })
	public caseHoldUntil: Date | null;

	@Column('integer')
	public version: number;

	@Column('timestamptz', { nullable: true })
	public purgedAt: Date | null;
}
