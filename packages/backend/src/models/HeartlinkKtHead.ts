/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_kt_head')
export class HeartlinkKtHead {
	@Column('text')
	public frontier: string;

	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_kt_head' })
	public logId: string;

	@PrimaryColumn('bigint', { transformer: decimalCounter, primaryKeyConstraintName: 'pk_heartlink_kt_head' })
	public treeSize: string;

	@Column('text')
	public root: string;

	@Column('text')
	public signedHead: string;

	@Column('timestamptz')
	public createdAt: Date;

	@Column('text', { array: true, nullable: true })
	public witnesses: string[] | null;
}
