/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';
import type { Affinity, History, Profile, Region, Visibility, Stats } from '@/core/game-profiles/schema.js';

@Entity('game_profile')
@Index('IDX_game_profile_account', ['userId', 'region', 'uid'], { unique: true })
export class MiGameProfile {
	@PrimaryColumn({ ...id(), primaryKeyConstraintName: 'PK_game_profile' })
	public id: string;

	@Column(id())
	public userId: string;

	@ManyToOne(() => MiUser, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'userId', foreignKeyConstraintName: 'FK_game_profile_owner' })
	public user: MiUser | null;

	@Column('varchar', { length: 8 })
	public region: Region;

	@Column('varchar', { length: 32 })
	public uid: string;

	@Column('boolean')
	public active: boolean;

	@Column('boolean')
	public primary: boolean;

	// A binding generation, not a last-write counter. Changes invalidate offline queues.
	@Column('integer')
	public revision: number;

	@Column('jsonb')
	public visibility: Visibility;

	@Column('jsonb')
	public profile: Profile;

	@Column('jsonb')
	public fieldTimes: Partial<Record<keyof Profile, number>>;

	@Column('jsonb')
	public history: History;

	@Column('jsonb')
	public stats: Stats;

	@Column('jsonb')
	public affinity: Affinity;

	@Column('timestamp with time zone', { nullable: true })
	public affinityAt: Date | null;

	@Column('timestamp with time zone', { nullable: true })
	public updatedAt: Date | null;
}
