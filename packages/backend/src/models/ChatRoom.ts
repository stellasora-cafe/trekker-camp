/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { PrimaryColumn, Entity, Index, JoinColumn, Column, ManyToOne } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';

@Entity('chat_room')
export class MiChatRoom {
	@PrimaryColumn(id())
	public id: string;

	@Column('varchar', {
		length: 256,
	})
	public name: string;

	@Index()
	@Column({
		...id(),
	})
	public ownerId: MiUser['id'];

	@ManyToOne(() => MiUser, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public owner: MiUser | null;

	@Column('varchar', {
		length: 2048, default: '',
	})
	public description: string;

	@Column('boolean', {
		default: false,
	})
	public isArchived: boolean;

	@Column('smallint', { default: 0 })
	public protocolVersion: number;

	@Column('integer', { default: 0 })
	public currentEpoch: number;

	@Column('integer', { default: 0 })
	public rosterRev: number;

	@Column('boolean', { default: true })
	public historyVisibleToNewMembers: boolean;

	@Column('integer', { default: 0 })
	public metaRev: number;

	@Column('text', { nullable: true })
	public metadataCiphertext: string | null;

	@Column('integer', { default: 1 })
	public policyRev: number;

	@Column('text', { nullable: true })
	public policyRecord: string | null;

	@Column('text', { nullable: true })
	public metadataRecord: string | null;

	@Column('timestamptz', { nullable: true })
	public terminatedAt: Date | null;

	@Column('text', { nullable: true })
	public terminationRecord: string | null;

	@Column('text', { nullable: true })
	public terminationStamp: string | null;
}
