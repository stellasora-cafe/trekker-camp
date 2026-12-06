/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { decodeCbor, encodeCbor } from '@trekker-camp/heartlink-crypto';
import { StagedTransaction } from '../core/store.js';
import type { Transaction, VaultNodeStore } from '../core/store.js';

type Parameter = string | number | Uint8Array | null;
export interface PostgresClient {
	query(sql: string, values?: Parameter[]): Promise<{ rows: Record<string, unknown>[] }>;
	release(): void;
}
export interface PostgresPool {
	connect(): Promise<PostgresClient>;
}
// postgres.js leases a connection with reserve() and executes parameterized SQL with unsafe().
export function postgresJsPool(sql: { reserve(): Promise<{ unsafe(sql: string, values?: Parameter[]): PromiseLike<Record<string, unknown>[]>; release(): void }> }): PostgresPool {
	return { async connect() {
		const lease = await sql.reserve();
		return { query: async (q, args) => ({ rows: await lease.unsafe(q, args) }), release: () => lease.release() };
	} };
}
export class PostgresStore implements VaultNodeStore {
	constructor(private readonly pool: PostgresPool) {}
	withUserTransaction<T>(user: string, fn: (tx: Transaction) => Promise<T>) {
		return this.run('user/' + user, fn);
	}
	withWitnessTransaction<T>(fn: (tx: Transaction) => Promise<T>) {
		return this.run('witness', fn);
	}
	private async run<T>(scope: string, fn: (tx: Transaction) => Promise<T>) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query('INSERT INTO vault_scope(scope) VALUES ($1) ON CONFLICT DO NOTHING', [scope]);
			await client.query('SELECT scope FROM vault_scope WHERE scope=$1 FOR UPDATE', [scope]);
			const tx = new StagedTransaction(async (bucket, key) => {
				const { rows } = await client.query('SELECT value FROM vault_record WHERE scope=$1 AND bucket=$2 AND key=$3', [scope, bucket, key]);
				return rows.length ? decodeCbor(new Uint8Array(rows[0].value as Uint8Array)) : null;
			});
			const result = await fn(tx);
			// The scope row above serializes cleanup with ticket consumption.
			await client.query('DELETE FROM vault_record WHERE scope=$1 AND (bucket,key) IN (SELECT bucket,key FROM vault_record WHERE scope=$1 AND expires <= $2 ORDER BY expires LIMIT 256)', [scope, Date.now()]);
			for (const { bucket, key, value, expiresAt } of tx.writes.values()) {
				if (value === null) await client.query('DELETE FROM vault_record WHERE scope=$1 AND bucket=$2 AND key=$3', [scope, bucket, key]);
				else await client.query('INSERT INTO vault_record(scope,bucket,key,value,expires) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(scope,bucket,key) DO UPDATE SET value=excluded.value,expires=excluded.expires', [scope, bucket, key, encodeCbor(value), expiresAt]);
			}
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}
}
