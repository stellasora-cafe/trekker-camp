/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from './sqlite-store.js';

export class VpsSqliteStore extends SqliteStore {
	private readonly database: DatabaseSync;
	constructor(path: string) {
		const db = new DatabaseSync(path);
		db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;');
		super({
			rows: (sql, ...args) => db.prepare(sql).all(...args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v)),
			atomic(fn) {
				db.exec('BEGIN IMMEDIATE');
				try {
					const result = fn();
					db.exec('COMMIT');
					return result;
				} catch (error) {
					db.exec('ROLLBACK');
					throw error;
				}
			},
		});
		this.database = db;
	}
	close() {
		this.database.close();
	}
}
