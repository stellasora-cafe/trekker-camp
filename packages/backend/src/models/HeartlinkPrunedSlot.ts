/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Entity, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_pruned_slot')
export class HeartlinkPrunedSlot {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_pruned_slot' })
	public convId: string;

	@PrimaryColumn('bigint', { primaryKeyConstraintName: 'pk_heartlink_pruned_slot', transformer: decimalCounter })
	public convSeq: string;
}
