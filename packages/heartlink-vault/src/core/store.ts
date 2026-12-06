/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Cbor } from '@trekker-camp/heartlink-crypto';

// Each callback sees a private view. A rejection rolls back every write. An adapter
// may retry a callback after a concurrent commit, so callbacks must have no external effects.
export type Bucket = 'slot' | 'session' | 'ticket' | 'receipt' | 'eval' | 'manifest' | 'witness' | 'history' | 'account';
export interface Transaction {
	get(bucket: Bucket, key: string): Promise<Cbor | null>;
	put(bucket: Bucket, key: string, value: Cbor, expiresAt?: number): void;
	delete(bucket: Bucket, key: string): void;
}
export interface VaultNodeStore {
	withUserTransaction<T>(userId: string, fn: (tx: Transaction) => Promise<T>): Promise<T>;
	withWitnessTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T>;
}

export type Mutation = { bucket: Bucket; key: string; value: Cbor | null; expiresAt: number | null };
export class StagedTransaction implements Transaction {
	readonly writes = new Map<string, Mutation>();
	constructor(private readonly read: (bucket: Bucket, key: string) => Promise<Cbor | null>) {}
	async get(bucket: Bucket, key: string) {
		const pending = this.writes.get(bucket + '/' + key);
		return pending ? pending.value : this.read(bucket, key);
	}
	put(bucket: Bucket, key: string, value: Cbor, expiresAt: number | null = null) {
		this.writes.set(bucket + '/' + key, { bucket, key, value, expiresAt });
	}
	delete(bucket: Bucket, key: string) {
		this.put(bucket, key, null);
	}
}
