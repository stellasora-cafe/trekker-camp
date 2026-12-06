/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, PrimaryColumn } from 'typeorm';
import { HeartlinkAbuseCase } from './HeartlinkAbuseCase.js';

@Entity('heartlink_case_part')
@ForeignKey(() => HeartlinkAbuseCase, ['reportId'], ['reportId'], { name: 'fk_heartlink_case_part_reportid', onDelete: 'CASCADE' })
export class HeartlinkCasePart {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_case_part' })
	public reportId: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_case_part' })
	public role: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_case_part' })
	public requestId: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_case_part' })
	public blobId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_case_part' })
	public index: number;

	@Column('integer')
	public size: number;

	@Column('text')
	public sealed: string;

	@Column('timestamptz', { nullable: true })
	public expiresAt: Date | null;

	@Column('text', { nullable: true })
	public evidenceId: string | null;
}
