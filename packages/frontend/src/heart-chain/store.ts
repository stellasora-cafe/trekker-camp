/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 心链私钥只放 IndexedDB。不用 idb-proxy：那个封装失败时会退回 localStorage。
 * 打不开数据库就失败，不把密钥写到别处。
 */

const DB_NAME = 'heart-chain';
const STORE = 'kv';

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		if (typeof indexedDB === 'undefined') {
			reject(new Error('unavailable'));
			return;
		}
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('unavailable'));
	});
}

export async function heartChainStoreGet<T>(key: string): Promise<T | null> {
	const db = await openDb();
	try {
		return await new Promise((resolve, reject) => {
			const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
			request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
			request.onerror = () => reject(request.error ?? new Error('unavailable'));
		});
	} finally {
		db.close();
	}
}

export async function heartChainStoreSet(key: string, value: unknown): Promise<void> {
	await heartChainStoreSetMany([[key, value]]);
}

export async function heartChainStoreSetMany(entries: [string, unknown][]): Promise<void> {
	if (entries.length === 0) return;
	const db = await openDb();
	try {
		await new Promise<void>((resolve, reject) => {
			const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
			for (const [key, value] of entries) store.put(value, key);
			store.transaction.oncomplete = () => resolve();
			store.transaction.onerror = () => reject(store.transaction.error ?? new Error('unavailable'));
			store.transaction.onabort = () => reject(store.transaction.error ?? new Error('unavailable'));
		});
	} finally {
		db.close();
	}
}
