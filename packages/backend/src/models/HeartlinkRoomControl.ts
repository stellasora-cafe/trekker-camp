/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_room_control')
export class HeartlinkRoomControl {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_room_control' })
	public convId: string;

	@PrimaryColumn('bigint', { transformer: decimalCounter, primaryKeyConstraintName: 'pk_heartlink_room_control' })
	public convSeq: string;

	@Column('text')
	public record: string;

	@Column('text')
	public kind: string;

	@Column('text')
	public stampBody: string;

	@Column('text')
	public serverStamp: string;
}
