/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('heartlink_identity')
@Index('idx_heartlink_identity_user_id', ['userId'], { unique: true, where: "(status = 'active'::text)" })
@Index('idx_heartlink_identity_active_opaque', ['opaqueAccountId'], { unique: true, where: "(status = 'active'::text)" })
export class HeartlinkIdentity {
	@Column('text')
	public opaqueAccountId: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_identity' })
	public userId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_identity' })
	public identityGen: number;

	@Column('text')
	public ik: string;

	@Column('integer')
	public inboxGen: number;

	@Column('text')
	public inboxBundle: string;

	@Column('integer')
	public directoryRev: number;

	@Column('integer')
	public securityRev: number;

	@Column('text')
	public ktRef: string;

	@Column('text')
	public status: string;
}
