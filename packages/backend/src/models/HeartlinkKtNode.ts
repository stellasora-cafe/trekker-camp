/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('heartlink_kt_node')
export class HeartlinkKtNode {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_kt_node' })
	public position: string;

	@Column('text')
	public hash: string;
}
