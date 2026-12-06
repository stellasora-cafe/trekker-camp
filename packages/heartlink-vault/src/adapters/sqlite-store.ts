/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { decodeCbor, encodeCbor } from '@trekker-camp/heartlink-crypto';
import { StagedTransaction } from '../core/store.js';
import type { Transaction, VaultNodeStore } from '../core/store.js';

type Binding = string | number | ArrayBuffer | null;
export interface SqliteBackend {
	rows(sql: string, ...bindings: Binding[]): Record<string, unknown>[];
	atomic<T>(fn: () => T): T;
}
export class SqliteStore implements VaultNodeStore {
	private initialized = false;
	constructor(private readonly db: SqliteBackend) {}
	private hasSchema() {
		this.initialized ||= this.db.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scope_version'").length > 0;
		return this.initialized;
	}
	private initialize() {
		if (this.initialized) return;
		const db = this.db;
		db.atomic(() => {
			db.rows('CREATE TABLE IF NOT EXISTS scope_version (scope TEXT PRIMARY KEY, version INTEGER NOT NULL)');
			db.rows('CREATE TABLE IF NOT EXISTS vault_record (scope TEXT, bucket TEXT, key TEXT, value BLOB NOT NULL, expires INTEGER, PRIMARY KEY(scope,bucket,key))');
			db.rows('CREATE INDEX IF NOT EXISTS vault_expiry ON vault_record(scope,expires) WHERE expires IS NOT NULL');
			db.rows('CREATE INDEX IF NOT EXISTS vault_sweep ON vault_record(expires) WHERE expires IS NOT NULL');
		});
		this.initialized = true;
	}
	nextExpiry(): number | null {
		return this.hasSchema() ? this.db.rows('SELECT MIN(expires) AS next FROM vault_record WHERE expires IS NOT NULL')[0].next as number | null : null;
	}
	purgeExpired(now = Date.now()): number | null {
		if (!this.hasSchema()) return null;
		return this.db.atomic(() => {
			this.db.rows('UPDATE scope_version SET version=version+1 WHERE scope IN (SELECT scope FROM vault_record WHERE expires<=?)', now);
			this.db.rows('DELETE FROM vault_record WHERE expires<=?', now);
			return this.nextExpiry();
		});
	}
	withUserTransaction<T>(userId: string, fn: (tx: Transaction) => Promise<T>) {
		return this.run('user/' + userId, fn);
	}
	withWitnessTransaction<T>(fn: (tx: Transaction) => Promise<T>) {
		return this.run('witness', fn);
	}
	private version(scope: string) {
		if (!this.hasSchema()) return 0;
		return this.db.rows('SELECT version FROM scope_version WHERE scope=?', scope)[0]?.version ?? 0;
	}
	private async run<T>(scope: string, fn: (tx: Transaction) => Promise<T>) {
		// WebCrypto yields. Validate the optimistic read version under the durable
		// write lock before releasing any response, including a read-only response.
		for (let attempt = 0; attempt < 64; attempt++) {
			const version = this.version(scope);
			const tx = new StagedTransaction(async (bucket, key) => {
				if (!this.hasSchema()) return null;
				const row = this.db.rows('SELECT value FROM vault_record WHERE scope=? AND bucket=? AND key=?', scope, bucket, key)[0];
				return row ? decodeCbor(new Uint8Array(row.value as ArrayBuffer)) : null;
			});
			const result = await fn(tx);
			if (tx.writes.size) this.initialize();
			const committed = this.db.atomic(() => {
				if (version !== this.version(scope)) return false;
				if (!tx.writes.size) return true;
				this.db.rows('INSERT INTO scope_version VALUES (?,1) ON CONFLICT(scope) DO UPDATE SET version=version+1', scope);
				this.db.rows('DELETE FROM vault_record WHERE scope=? AND expires<=?', scope, Date.now());
				for (const { bucket, key, value, expiresAt } of tx.writes.values()) {
					if (value === null) this.db.rows('DELETE FROM vault_record WHERE scope=? AND bucket=? AND key=?', scope, bucket, key);
					else this.db.rows('INSERT OR REPLACE INTO vault_record VALUES (?,?,?,?,?)', scope, bucket, key, encodeCbor(value).buffer, expiresAt);
				}
				return true;
			});
			if (committed) return result;
		}
		throw new Error('Vault transaction conflict retry limit exceeded');
	}
}
