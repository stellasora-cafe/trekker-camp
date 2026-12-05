/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';
import { HeartlinkAbuseAppeal } from './HeartlinkAbuseAppeal.js';
import { HeartlinkAbuseCase } from './HeartlinkAbuseCase.js';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_abuse_evidence')
@Index('idx_heartlink_abuse_evidence_report_id_actor_user_id_round_req', ['reportId', 'actorUserId', 'round', 'requestId', 'convSeq'], { unique: true })
@ForeignKey(() => HeartlinkAbuseCase, ['reportId'], ['reportId'], { name: 'fk_heartlink_abuse_evidence_reportid', onDelete: 'CASCADE' })
@ForeignKey(() => HeartlinkAbuseAppeal, ['appealId'], ['appealId'], { name: 'fk_heartlink_abuse_evidence_appealid', onDelete: 'CASCADE' })
export class HeartlinkAbuseEvidence {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_abuse_evidence' })
	public evidenceId: string;

	@Column('text')
	public reportId: string;

	@Column('text')
	public actorUserId: string;

	@Column('text')
	public submitterRole: string;

	@Column('text', { nullable: true })
	public appealId: string | null;

	@Column('integer')
	public round: number;

	@Column('text')
	public requestId: string;

	@Column('text')
	public messageId: string;

	@Column('text')
	public convId: string;

	@Column('bigint', { transformer: decimalCounter })
	public convSeq: string;

	@Column('bigint', { transformer: decimalCounter })
	public serverCreatedAt: string;

	@Column('jsonb')
	public selectedAttachments: unknown;

	@Column('bigint', { transformer: decimalCounter, nullable: true })
	public sourceMessageDeletedAt: string | null;

	@Column('text')
	public caseKeyId: string;

	@Column('text')
	public packageCiphertext: string;

	@Column('text')
	public verifierVersion: string;

	@Column('text')
	public verificationLevel: string;

	@Column('text', { nullable: true })
	public peerReceipt: string | null;

	@Column('text')
	public verificationStatus: string;

	@Column('text')
	public accessAuditRef: string;
}
