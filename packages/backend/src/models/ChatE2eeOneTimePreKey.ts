/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';

/** 尚未领走的一次性预密钥公钥。私钥只在设备上，领取后删除。 */
@Entity('chat_e2ee_onetime_prekey')
@Index('IDX_chat_e2ee_otk_key', ['userId', 'deviceId', 'preKeyId'], { unique: true })
export class MiChatE2eeOneTimePreKey {
	@PrimaryColumn({ ...id(), primaryKeyConstraintName: 'PK_chat_e2ee_otk' })
	public id: string;

	@Column(id())
	public userId: MiUser['id'];

	@ManyToOne(() => MiUser, { onDelete: 'CASCADE' })
	@JoinColumn({ foreignKeyConstraintName: 'FK_chat_e2ee_otk_user' })
	public user: MiUser | null;

	@Column('smallint')
	public deviceId: number;

	@Column('integer')
	public preKeyId: number;

	@Column('varchar', { length: 64 })
	public publicKey: string;
}
