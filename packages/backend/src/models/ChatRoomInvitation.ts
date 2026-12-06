/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { PrimaryColumn, Entity, Index, JoinColumn, Column, ManyToOne } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';
import { MiChatRoom } from './ChatRoom.js';

@Entity('chat_room_invitation')
@Index(['userId', 'roomId'], { unique: true })
export class MiChatRoomInvitation {
	@PrimaryColumn(id())
	public id: string;

	@Index()
	@Column({
		...id(),
	})
	public userId: MiUser['id'];

	@ManyToOne(() => MiUser, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public user: MiUser | null;

	@Index()
	@Column({
		...id(),
	})
	public roomId: MiChatRoom['id'];

	@ManyToOne(() => MiChatRoom, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public room: MiChatRoom | null;

	@Column('boolean', {
		default: false,
	})
	public ignored: boolean;

	@Column('text', { nullable: true })
	public nonce: string | null;

	@Column('timestamptz', { nullable: true })
	public expiresAt: Date | null;

	@Column('text', { nullable: true })
	public signedInvite: string | null;

	@Column('integer', { nullable: true })
	public inviteeIdentityGen: number | null;

	@Column('integer', { nullable: true })
	public previewMetaRev: number | null;

	@Column('text', { nullable: true })
	public previewCipherHash: string | null;

	@Column('text', { nullable: true })
	public previewEnvelope: string | null;

	@Column('timestamptz', { nullable: true })
	public consumedAt: Date | null;
}
