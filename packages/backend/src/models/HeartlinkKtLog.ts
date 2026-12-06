/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_kt_log')
@Index('idx_heartlink_kt_log_user_id_directory_rev', ['userId', 'directoryRev'], { unique: true })
export class HeartlinkKtLog {
	@Column('text')
	public opId: string;

	@Column('text')
	public requestHash: string;

	@Column('integer')
	public securityRev: number;

	@Column('text')
	public snapshot: string;

	@Column('text')
	public entryHash: string;

	@Column('text', { nullable: true })
	public grantSnapshot: string | null;

	@PrimaryColumn('bigint', { transformer: decimalCounter, primaryKeyConstraintName: 'pk_heartlink_kt_log' })
	public leafIndex: string;

	@Column('text')
	public userId: string;

	@Column('integer')
	public directoryRev: number;

	@Column('text')
	public leafHash: string;

	@Column('text')
	public event: string;

	@Column('text')
	public actorSig: string;

	@Column('text')
	public previousHash: string;
}
