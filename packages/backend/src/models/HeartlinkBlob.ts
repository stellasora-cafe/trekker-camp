/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Column, Entity, PrimaryColumn } from 'typeorm';
import { decimalCounter } from './util/decimal-counter.js';

@Entity('heartlink_blob')
export class HeartlinkBlob {
	@PrimaryColumn('text', { primaryKeyConstraintName: 'pk_heartlink_blob' })
	public blobId: string;

	@Column('text')
	public uploaderId: string;

	@Column('text')
	public convId: string;

	@Column('text')
	public cipherManifestHash: string;

	@Column('bigint', { transformer: decimalCounter })
	public cipherBytes: string;

	@Column('text')
	public uploadState: string;

	@Column('text', { nullable: true })
	public messageId: string | null;

	@Column('timestamptz')
	public referenceExpiry: Date;

	@Column('text', { default: 'original' })
	public streamKind: string;

	@Column('bigint', { transformer: decimalCounter, default: 1 })
	public expectedParts: string;

	@Column('text', { nullable: true })
	public manifest: string | null;

	@Column('text')
	public objectPath: string;

	@Column('jsonb')
	public caseRefs: unknown;
}
