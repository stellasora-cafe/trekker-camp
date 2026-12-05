/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('heartlink_agent_challenge')
export class HeartlinkAgentChallenge {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_agent_challenge' })
	public nonce: string;

	@Column('text')
	public tokenBindingId: string;

	@Column('timestamptz')
	public expiresAt: Date;
}
