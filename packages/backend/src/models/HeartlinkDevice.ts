/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('heartlink_device')
@Index('idx_heartlink_device_user_id_identity_gen', ['userId', 'identityGen'])
export class HeartlinkDevice {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_device' })
	public deviceId: string;

	@Column('text')
	public userId: string;

	@Column('integer')
	public identityGen: number;

	@Column('text')
	public kind: string;

	@Column('text')
	public signPk: string;

	@Column('text')
	public kemPk: string;

	@Column('text')
	public ownerCert: string;

	@Column('text', { nullable: true })
	public delegationId: string | null;

	@Column('timestamptz')
	public createdAt: Date;

	@Column('timestamptz', { nullable: true })
	public revokedAt: Date | null;

	@Column('text', { nullable: true })
	public sessionBinding: string | null;
}
