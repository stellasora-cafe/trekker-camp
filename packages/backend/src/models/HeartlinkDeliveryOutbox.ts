/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_delivery_outbox')
export class HeartlinkDeliveryOutbox {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_delivery_outbox' })
	public messageId: string;

	@Column('text')
	public convId: string;

	@Column('bigint', { transformer: decimalCounter })
	public convSeq: string;
}
