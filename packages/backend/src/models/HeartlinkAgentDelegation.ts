/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('heartlink_agent_delegation')
@Index('idx_heartlink_agent_delegation_user_id', ['userId'])
@Index('idx_heartlink_agent_delegation_agent_device_id', ['agentDeviceId'], { unique: true })
@Index('idx_heartlink_agent_delegation_token_binding_id', ['tokenBindingId'], { unique: true })
@Index('idx_heartlink_agent_delegation_expires_at', ['expiresAt'])
export class HeartlinkAgentDelegation {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_agent_delegation' })
	public delegationId: string;

	@Column('text')
	public userId: string;

	@Column('text')
	public agentDeviceId: string;

	@Column('text')
	public tokenBindingId: string;

	@Column('text')
	public scopeKind: string;

	@Column('jsonb')
	public scopeValues: unknown;

	@Column('text')
	public mode: string;

	@Column('text')
	public historyMode: string;

	@Column('timestamptz')
	public notBefore: Date;

	@Column('timestamptz')
	public expiresAt: Date;

	@Column('integer', { default: 604800 })
	public leaseSeconds: number;

	@Column('boolean', { default: true })
	public autoRenew: boolean;

	@Column('timestamptz')
	public lastRenewedAt: Date;

	@Column('timestamptz', { default: () => 'now()' })
	public grantedAt: Date;

	@Column('integer')
	public identityGen: number;

	@Column('integer')
	public serial: number;

	@Column('text')
	public cert: string;

	@Column('timestamptz', { nullable: true })
	public revokedAt: Date | null;

	@Column('jsonb')
	public cutoffs: unknown;

	@Column('integer', { default: 0 })
	public securityRev: number;

	@Column('timestamptz', { nullable: true })
	public tokenExpiresAt: Date | null;

	@Column('text', { nullable: true })
	public refreshHash: string | null;
}
