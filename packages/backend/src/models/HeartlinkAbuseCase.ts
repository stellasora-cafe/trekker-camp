/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, PrimaryColumn } from 'typeorm';
import { MiAbuseUserReport } from './AbuseUserReport.js';

@Entity('heartlink_abuse_case')
@ForeignKey(() => MiAbuseUserReport, ['compatibilityId'], ['id'], { name: 'fk_heartlink_abuse_case_compatibilityid', onDelete: 'SET NULL' })
export class HeartlinkAbuseCase {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_case' })
	public reportId: string;

	@Column('text')
	public convId: string;

	@Column('text')
	public reporterSubject: string;

	@Column('text')
	public respondentSubject: string;

	@Column('jsonb')
	public accessSnapshot: unknown;

	@Column('text', { nullable: true })
	public compatibilityId: string | null;

	@Column('text')
	public caseKeyId: string;

	@Column('timestamptz')
	public createdAt: Date;
}
