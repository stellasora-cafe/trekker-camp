/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { SqliteStore } from './sqlite-store.js';

export interface DurableStorage {
	sql: { exec(sql: string, ...bindings: (string | number | ArrayBuffer | null)[]): { toArray(): Record<string, unknown>[] } };
	transactionSync<T>(fn: () => T): T;
}
export class DurableObjectStore extends SqliteStore {
	constructor(storage: DurableStorage) {
		super({
			rows: (sql, ...bindings) => storage.sql.exec(sql, ...bindings).toArray(),
			atomic: fn => storage.transactionSync(fn),
		});
	}
}
