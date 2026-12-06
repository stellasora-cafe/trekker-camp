/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';
import { HeartlinkAbuseCase } from './HeartlinkAbuseCase.js';

@Entity('heartlink_abuse_submission')
@Index('idx_heartlink_abuse_submission_pending_notice', ['pendingNotice'])
@ForeignKey(() => HeartlinkAbuseCase, ['reportId'], ['reportId'], { name: 'fk_heartlink_abuse_submission_reportid', onDelete: 'CASCADE' })
export class HeartlinkAbuseSubmission {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_submission' })
	public actorUserId: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_submission' })
	public opKind: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_submission' })
	public reportId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_abuse_submission' })
	public round: number;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_submission' })
	public requestId: string;

	@Column('text')
	public packageHash: string;

	@Column('text')
	public binding: string;

	@Column('text')
	public receipt: string;

	@Column('timestamptz', { default: () => 'now()' })
	public createdAt: Date;

	@Column('text', { nullable: true })
	public pendingNotice: string | null;
}
