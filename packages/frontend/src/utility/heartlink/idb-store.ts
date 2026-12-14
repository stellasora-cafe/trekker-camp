/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type StorageMode = 'indexeddb' | 'memory_only';

interface CipherPage {
	iv: Uint8Array<ArrayBuffer>;
	body: ArrayBuffer;
}

export interface RecordsTransaction {
	get<T>(key: string): Promise<T | undefined>;
	keys(prefix: string): Promise<string[]>;
	put(key: string, value: unknown): void;
	remove(key: string): void;
}

const evidenceLifetime = 72 * 3600000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const keySpec = { name: 'AES-GCM', length: 256 };
const databaseName = (origin: string, userId: string) => 'heartlink-v1:' + encodeURIComponent(new URL(origin).origin) + ':' + encodeURIComponent(userId);

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function deleteDatabaseBounded(name: string, timeoutMs = 3000): Promise<void> {
	return new Promise((resolve, reject) => {
		const deletion = indexedDB.deleteDatabase(name);
		let settled = false;
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			reject(err);
		};
		const timer = window.setTimeout(() => fail(new Error('STORAGE_UNAVAILABLE')), timeoutMs);
		deletion.onsuccess = () => {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			resolve();
		};
		deletion.onblocked = () => fail(new Error('STORAGE_UNAVAILABLE'));
		deletion.onerror = () => fail(deletion.error ?? new Error('STORAGE_UNAVAILABLE'));
	});
}

function zeroBuffers(value: unknown, seen = new WeakSet<object>()) {
	if (ArrayBuffer.isView(value)) {
		new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(0);
		return;
	}
	if (value instanceof ArrayBuffer) {
		new Uint8Array(value).fill(0);
		return;
	}
	if (value && typeof value === 'object') {
		if (seen.has(value)) return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) zeroBuffers(item, seen);
		} else if (value instanceof Map) {
			for (const [k, v] of value) {
				zeroBuffers(k, seen);
				zeroBuffers(v, seen);
			}
		} else if (value instanceof Set) {
			for (const item of value) zeroBuffers(item, seen);
		} else {
			for (const item of Object.values(value)) zeroBuffers(item, seen);
		}
	}
}

async function openDatabase(name: string) {
	const req = indexedDB.open(name, 1);
	req.onupgradeneeded = () => req.result.createObjectStore('records');
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		let blocked = false;
		req.onsuccess = () => blocked ? req.result.close() : resolve(req.result);
		req.onerror = () => reject(req.error);
		req.onblocked = () => {
			blocked = true;
			reject(new Error('STORAGE_UNAVAILABLE'));
		};
	});
	db.onversionchange = () => db.close();
	return db;
}

async function transact<T>(db: IDBDatabase, mode: IDBTransactionMode, action: (tx: RecordsTransaction) => Promise<T>) {
	const transaction = db.transaction('records', mode);
	const records = transaction.objectStore('records');
	const done = new Promise<void>((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () => reject(transaction.error ?? new Error('STORE_ABORTED'));
	});
	const result = action({
		get: key => request(records.get(key)),
		keys: async prefix => (await request(records.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff')))) as string[],
		put: (key, value) => { records.put(value, key); },
		remove: key => { records.delete(key); },
	}).catch(error => {
		try { transaction.abort(); } catch { /* Already aborted. */ }
		throw error;
	});
	return (await Promise.all([result, done]))[0];
}

export async function sealPage(key: CryptoKey, id: string, data: Uint8Array): Promise<CipherPage> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(id) }, key, new Uint8Array(data));
	return { iv, body };
}

export function openPage(key: CryptoKey, id: string, page: CipherPage) {
	return crypto.subtle.decrypt({ name: 'AES-GCM', iv: page.iv, additionalData: encoder.encode(id) }, key, page.body).then(bytes => new Uint8Array(bytes));
}

export class AccountStore {
	private memory = new Map<string, unknown>();
	private tail = Promise.resolve();
	private closed = false;
	private constructor(private db: IDBDatabase | null, private lwk: CryptoKey | null, readonly storageMode: StorageMode) {}

	static async open(origin: string, userId: string): Promise<AccountStore> {
		const candidate = await crypto.subtle.generateKey(keySpec, false, ['encrypt', 'decrypt']);
		let db: IDBDatabase | null = null;
		let store: AccountStore;
		try {
			db = await openDatabase(databaseName(origin, userId));
			await transact(db, 'readwrite', async tx => {
				if (await tx.get('wiping')) throw new Error('WIPE_PENDING');
				if (!await tx.get('lwk')) tx.put('lwk', candidate);
			});
			const persisted = await transact(db, 'readonly', tx => tx.get<CryptoKey>('lwk'));
			if (!persisted || persisted.extractable || persisted.algorithm.name !== 'AES-GCM') throw new Error('INVALID_LWK');
			await openPage(persisted, 'probe', await sealPage(persisted, 'probe', new Uint8Array()));
			store = new AccountStore(db, persisted, 'indexeddb');
		} catch (error) {
			db?.close();
			if (error instanceof Error && error.message === 'WIPE_PENDING') {
				try {
					await deleteDatabaseBounded(databaseName(origin, userId));
					return this.open(origin, userId);
				} catch {
					store = new AccountStore(null, candidate, 'memory_only');
				}
			} else if (error instanceof Error && error.message === 'INVALID_LWK') {
				throw error;
			} else {
				store = new AccountStore(null, candidate, 'memory_only');
			}
		}
		await store.sweepEvidence();
		return store;
	}

	close() {
		this.closed = true;
		this.lwk = null;
		this.db?.close();
		for (const value of this.memory.values()) zeroBuffers(value);
		this.memory.clear();
	}

	transaction<T>(mode: IDBTransactionMode, action: (tx: RecordsTransaction) => Promise<T>): Promise<T> {
		if (this.closed) throw new Error('ACCOUNT_LOCKED');
		if (this.db) return transact(this.db, mode, action);
		const result = this.tail.then(async () => {
			if (this.closed) throw new Error('ACCOUNT_LOCKED');
			const records = new Map(this.memory);
			const value = await action({
				get: async <V>(key: string) => structuredClone(records.get(key)) as V | undefined,
				put: (key, data) => { records.set(key, structuredClone(data)); },
				remove: key => { records.delete(key); },
				keys: async prefix => [...records.keys()].filter(k => k.startsWith(prefix)),
			});
			if (this.closed) throw new Error('ACCOUNT_LOCKED');
			if (mode === 'readwrite') this.memory = records;
			return value;
		});
		this.tail = result.then(() => {}, () => {});
		return result;
	}

	private key() {
		if (!this.lwk) throw new Error('ACCOUNT_LOCKED');
		return this.lwk;
	}

	async saveSecret(id: string, data: Uint8Array, onlyIfAbsent = false) {
		const key = 'secret:' + id;
		const page = await sealPage(this.key(), key, data);
		await this.transaction('readwrite', async tx => {
			if (onlyIfAbsent && await tx.get(key)) throw new Error('HEARTLINK_CONFLICT');
			tx.put(key, page);
		});
	}

	async loadSecret(id: string) {
		const key = 'secret:' + id;
		const page = await this.transaction('readonly', tx => tx.get<CipherPage>(key));
		return page && openPage(this.key(), key, page);
	}

	// A different tab may replace an encrypted record while it is being decrypted.
	async clearMatchingSecrets(id: string, matches: (value: Uint8Array) => boolean, related: string[] = []) {
		const key = 'secret:' + id;
		const page = await this.transaction('readonly', tx => tx.get<CipherPage>(key));
		if (!page || !matches(await openPage(this.key(), key, page))) return;
		await this.transaction('readwrite', async tx => {
			const current = await tx.get<CipherPage>(key);
			if (!current || !current.iv.every((byte, i) => byte === page.iv[i])) return;
			tx.remove(key);
			for (const item of related) tx.remove('secret:' + item);
		});
	}

	async saveIdentity(data: Uint8Array, registration?: Uint8Array, recovered?: Uint8Array, staging = false) {
		const key = this.key();
		const identityId = staging ? 'secret:reset-identity' : 'secret:identity';
		const registrationId = staging ? 'secret:reset-registration' : 'secret:registration';
		const identity = await sealPage(key, identityId, data);
		const recovery = recovered && await sealPage(key, 'secret:recovery-device', recovered);
		const receipt = registration && await sealPage(key, registrationId, registration);
		await this.transaction('readwrite', async tx => {
			if (await tx.get(identityId)) throw new Error('HEARTLINK_CONFLICT');
			tx.put(identityId, identity);
			if (receipt) tx.put(registrationId, receipt);
			if (recovery) tx.put('secret:recovery-device', recovery);
		});
	}

	async activateDevice(clear: string[], staging = false, replaced = false) {
		const staged = staging && await this.loadSecret('reset-identity');
		const newIdentity = staged && await sealPage(this.key(), 'secret:identity', staged);
		const marker = await sealPage(this.key(), 'secret:active-device', Uint8Array.of(1));
		await this.transaction('readwrite', async tx => {
			if (newIdentity) {
				if (replaced) {
					// Reset discards the old identity's message keys and local search index. A
					// replacement device for the same identity retains its history and drafts.
					for (const prefix of ['secret:epoch:', 'secret:inbox-key:', 'secret:outgoing:', 'secret:reaction:', 'doc:', 'posting:', 'refs:', 'progress:', 'index-version:']) {
						for (const key of await tx.keys(prefix)) tx.remove(key);
					}
					tx.remove('secret:agent-manifest');
					tx.remove('agent-manifest-head');
				}
				tx.put('secret:identity', newIdentity);
				for (const id of ['reset-identity', 'reset-registration', 'registration']) tx.remove('secret:' + id);
			}
			tx.put('secret:active-device', marker);
			for (const id of clear) tx.remove('secret:' + id);
		});
	}

	async saveAgentManifest(data: Uint8Array, revision: number, digest: string, revoked: string[]) {
		const key = 'secret:agent-manifest';
		const page = await sealPage(this.key(), key, data);
		return this.transaction('readwrite', async tx => {
			const prior = await tx.get<{ revision: number; digest: string }>('agent-manifest-head');
			if (prior && prior.revision > revision) throw new Error('STALE_EPOCH');
			if (prior && prior.revision === revision && prior.digest !== digest) throw new Error('HEARTLINK_CONFLICT');
			for (const id of revoked) tx.put('revoked-agent:' + id, true);
			tx.put('agent-manifest-head', { revision, digest });
			tx.put(key, page);
		});
	}

	async getOrCreateSearchKey() {
		const id = 'secret:searchKey';
		const candidate = await sealPage(this.key(), id, crypto.getRandomValues(new Uint8Array(32)));
		const page = await this.transaction('readwrite', async tx => {
			const current = await tx.get<CipherPage>(id);
			if (current) return current;
			tx.put(id, candidate);
			return candidate;
		});
		return openPage(this.key(), id, page);
	}

	reserveSenderCounter(convId: string, epoch: string | number, deviceId: string) {
		const id = 'counter:' + JSON.stringify([convId, String(epoch), deviceId]);
		return this.transaction('readwrite', async tx => {
			const n = BigInt(await tx.get<string>(id) ?? '0');
			if (n >= 1n << 63n) throw new Error('REKEY_REQUIRED');
			tx.put(id, (n + 1n).toString());
			return { n, clientMsgId: crypto.getRandomValues(new Uint8Array(16)) };
		});
	}

	saveDraft(id: string, draft: unknown) {
		return this.saveSecret('draft:' + id, encoder.encode(JSON.stringify(draft)));
	}

	async loadDraft(id: string): Promise<unknown> {
		const data = await this.loadSecret('draft:' + id);
		return data && JSON.parse(decoder.decode(data));
	}

	async clearDraft(id: string, sent?: { text: string; fileId: string | null }) {
		const key = 'secret:draft:' + id;
		if (!sent) return this.transaction('readwrite', async tx => tx.remove(key));
		return this.clearMatchingSecrets('draft:' + id, value => {
			const draft = JSON.parse(decoder.decode(value));
			return draft?.text === sent.text && draft?.fileId === sent.fileId;
		});
	}

	evidenceCacheEnabled() {
		return this.transaction('readonly', async tx => (await tx.get<boolean>('cache-enabled')) === true);
	}

	setEvidenceCacheEnabled(enabled: boolean) {
		return this.transaction('readwrite', async tx => {
			tx.put('cache-enabled', enabled);
			if (!enabled) for (const key of await tx.keys('evidence:')) tx.remove(key);
		});
	}

	async cacheDeleted(id: string, evidence: DeletedEvidence) {
		const key = 'evidence:' + id;
		const expires = Date.now() + evidenceLifetime;
		const page = await sealPage(this.key(), key, encoder.encode(JSON.stringify(evidence)));
		await this.transaction('readwrite', async tx => {
			if (await tx.get('cache-enabled') && !await tx.get(key)) tx.put(key, { expires, page });
		});
	}

	async readEvidence(id: string): Promise<DeletedEvidence | undefined> {
		const key = 'evidence:' + id;
		const page = await this.transaction('readwrite', async tx => {
			const row = await tx.get<{ expires: number; page: CipherPage }>(key);
			if (row && row.expires > Date.now() && await tx.get('cache-enabled')) return row.page;
			tx.remove(key);
			return undefined;
		});
		return page && JSON.parse(decoder.decode(await openPage(this.key(), key, page)));
	}

	private sweepEvidence() {
		return this.transaction('readwrite', async tx => {
			const enabled = await tx.get('cache-enabled');
			for (const key of await tx.keys('evidence:')) {
				const entry = await tx.get<{ expires: number }>(key);
				if (!enabled || !entry || entry.expires <= Date.now()) tx.remove(key);
			}
		});
	}
}

export interface DeletedEvidence { wire: string; stampBody: string; serverStamp: string }

const wipePrefix = 'heartlink-pending-wipe:';

export function pendingWipes() {
	return Object.keys(localStorage).filter(key => key.startsWith(wipePrefix));
}

export async function wipeAccountDatabase(origin: string, userId: string, persistent = false) {
	const name = databaseName(origin, userId);
	const marker = wipePrefix + name;
	let db: IDBDatabase | undefined;
	let confirmedAbsent = false;
	try {
		if (typeof indexedDB === 'undefined') throw new Error('STORAGE_UNAVAILABLE');
		if (!persistent && indexedDB.databases) {
			const databases = await indexedDB.databases();
			if (!databases.some(db => db.name === name)) {
				confirmedAbsent = true;
				localStorage.removeItem(marker);
				return;
			}
			persistent = true;
		}
		const req = indexedDB.open(name);
		// Retire an existing database only. Abort the implicit creation on first open.
		let absent = false;
		req.onupgradeneeded = event => {
			absent = event.oldVersion === 0;
			if (absent) req.transaction!.abort();
		};
		db = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
			let abandoned = false;
			const later = () => {
				abandoned = true;
				window.clearTimeout(timeout);
				reject(new Error('WIPE_PENDING'));
			};
			const timeout = window.setTimeout(later, 3000);
			req.onsuccess = () => {
				window.clearTimeout(timeout);
				if (abandoned) req.result.close();
				else resolve(req.result);
			};
			req.onerror = () => {
				window.clearTimeout(timeout);
				if (absent) {
					confirmedAbsent = true;
					resolve(undefined);
				} else {
					reject(req.error);
				}
			};
			req.onblocked = later;
		});
		if (db) {
			persistent = true;
			await transact(db, 'readwrite', async tx => {
				tx.remove('lwk');
				tx.put('wiping', true);
			});
			db.close();
			await deleteDatabaseBounded(name);
		}
		localStorage.removeItem(marker);
	} catch {
		if (persistent || !confirmedAbsent) {
			try { localStorage.setItem(marker, '1'); } catch { /* Storage access can be disabled during logout. */ }
		}
	} finally {
		db?.close();
	}
}

export async function retryPendingWipe(origin: string, userId: string) {
	const marker = wipePrefix + databaseName(origin, userId);
	try {
		if (!localStorage.getItem(marker)) return;
	} catch { return; }
	await wipeAccountDatabase(origin, userId, true);
	if (localStorage.getItem(marker)) throw new Error('STORAGE_UNAVAILABLE');
}

export function inspectLegacyDrafts(storage: Storage = localStorage): Record<string, unknown> {
	const value: unknown = JSON.parse(storage.getItem('chatMessageDrafts') ?? '{}');
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_DRAFT');
	return value as Record<string, unknown>;
}

export function clearLegacyDraft(id: string, storage: Storage = localStorage) {
	const drafts = inspectLegacyDrafts(storage);
	delete drafts[id];
	if (Object.keys(drafts).length) storage.setItem('chatMessageDrafts', JSON.stringify(drafts));
	else storage.removeItem('chatMessageDrafts');
}
