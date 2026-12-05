/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';
import { HeartlinkConversationEpoch } from './HeartlinkConversationEpoch.js';

@Entity('heartlink_key_envelope')
@Index('idx_heartlink_key_envelope_recipient_id', ['recipientId'])
@ForeignKey(() => HeartlinkConversationEpoch, ['convId', 'epoch'], ['convId', 'epoch'], { name: 'fk_heartlink_key_envelope_convid', onDelete: 'CASCADE' })
export class HeartlinkKeyEnvelope {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public convId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public epoch: number;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public recipientKind: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public recipientId: string;

	@PrimaryColumn('integer', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public keyGen: number;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public purpose: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_key_envelope' })
	public grantId: string;

	@Column('text')
	public issuerDeviceId: string;

	@Column('text')
	public recipientKeyHash: string;

	@Column('text')
	public kemCt: string;

	@Column('text')
	public sealedKey: string;

	@Column('text')
	public proof: string;

	@Column('text')
	public grantSig: string;
}
