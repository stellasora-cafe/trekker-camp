/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('heartlink_vault_blob')
@Index('idx_heartlink_vault_blob_user_id_op_id', ['userId', 'opId'], { unique: true })
export class HeartlinkVaultBlob {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_vault_blob' })
	public userId: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_vault_blob' })
	public kind: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_vault_blob' })
	public objectId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_vault_blob' })
	public revision: number;

	@Column('text')
	public providerId: string;

	@Column('integer')
	public keyGen: number;

	@Column('text')
	public prevHash: string;

	@Column('text')
	public ciphertext: string;

	@Column('text')
	public writerSig: string;

	@Column('text')
	public opId: string;

	@Column('text')
	public headHash: string;
}
