/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';

/** 心链设备的公钥目录。私钥不在这张表里。第一版每个用户一行。 */
@Entity('chat_e2ee_device')
@Index('IDX_chat_e2ee_device_user', ['userId'], { unique: true })
export class MiChatE2eeDevice {
	@PrimaryColumn({ ...id(), primaryKeyConstraintName: 'PK_chat_e2ee_device' })
	public id: string;

	@Column(id())
	public userId: MiUser['id'];

	@ManyToOne(() => MiUser, { onDelete: 'CASCADE' })
	@JoinColumn({ foreignKeyConstraintName: 'FK_chat_e2ee_device_user' })
	public user: MiUser | null;

	@Column('smallint')
	public deviceId: number;

	@Column('varchar', { length: 16 })
	public deviceClass: 'companion' | 'primary';

	@Column('integer')
	public registrationId: number;

	@Column('varchar', { length: 64 })
	public identityEd25519: string;

	@Column('varchar', { length: 64 })
	public identityX25519: string;

	@Column('varchar', { length: 128 })
	public identityX25519Sig: string;

	@Column('integer')
	public signedPreKeyId: number;

	@Column('varchar', { length: 64 })
	public signedPreKey: string;

	@Column('varchar', { length: 128 })
	public signedPreKeySig: string;

	@Column('integer')
	public kyberPreKeyId: number;

	@Column('varchar', { length: 4096 })
	public kyberPublic: string;

	@Column('varchar', { length: 128 })
	public kyberSig: string;
}
