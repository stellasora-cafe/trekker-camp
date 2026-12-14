/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { openPage, sealPage } from './idb-store.js';
import type { AccountStore } from './idb-store.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Page = Awaited<ReturnType<typeof sealPage>>;
export interface SearchMessage { messageId: string; seq: string; text: string }
export interface SearchProgress { indexedThroughSeq: string | null; isIndexingOlder: boolean; cursor?: string }

function fold(text: string) {
	return Array.from(text.normalize('NFKC'), c => c === 'ı' ? c : c.toUpperCase().toLowerCase()).join('').replaceAll('ß', 'ss').normalize('NFKC');
}

function tokens(text: string, index: boolean) {
	const result = new Set<string>();
	for (const run of text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
		const chars = [...run[0]];
		if (index) result.add('word:' + run[0]);
		for (const [i, char] of chars.entries()) {
			if (index || chars.length === 1) result.add(char);
			if (i) result.add(chars[i - 1] + char);
		}
	}
	return [...result];
}

export class LocalSearchIndex {
	private constructor(private store: AccountStore, private aes: CryptoKey, private hmac: CryptoKey) {}

	static async open(store: AccountStore) {
		const raw = await store.getOrCreateSearchKey();
		try {
			const hmac = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
			const master = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
			const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encoder.encode('heartlink/search/pages') },
				master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
			const index = new LocalSearchIndex(store, aes, hmac);
			const ids = await store.transaction('readonly', tx => tx.keys('progress:'));
			for (const id of ids) {
				const legacy = await store.transaction('readonly', tx => tx.get<SearchProgress>(id));
				if (!legacy || !('indexedThroughSeq' in legacy)) continue;
				const page = await sealPage(aes, id, encoder.encode(JSON.stringify(legacy)));
				await store.transaction('readwrite', async tx => {
					const current = await tx.get<SearchProgress>(id);
					if (current && 'indexedThroughSeq' in current && current.indexedThroughSeq === legacy.indexedThroughSeq && current.isIndexingOlder === legacy.isIndexingOlder) tx.put(id, page);
				});
			}
			return index;
		} finally {
			raw.fill(0);
		}
	}

	private async postingPrefixes(conv: string, text: string, index: boolean) {
		return Promise.all(tokens(fold(text), index).map(async token => {
			const hash = await crypto.subtle.sign('HMAC', this.hmac, encoder.encode(token));
			return 'posting:' + encodeURIComponent(conv) + ':' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') + ':';
		}));
	}

	private docPrefix(conv: string) {
		return 'doc:' + encodeURIComponent(conv) + ':';
	}

	private async docId(conv: string, messageId: string) {
		const bytes = await crypto.subtle.sign('HMAC', this.hmac, encoder.encode(JSON.stringify(['document', conv, messageId])));
		return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
	}

	async has(conv: string, messageId: string) {
		const key = this.docPrefix(conv) + await this.docId(conv, messageId);
		return this.store.transaction('readonly', async tx => Boolean(await tx.get(key) || await tx.get('deleted:' + key)));
	}

	async add(conv: string, msg: SearchMessage, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const docId = await this.docId(conv, msg.messageId);
		const key = this.docPrefix(conv) + docId;
		if (await this.store.transaction('readonly', async tx => Boolean(await tx.get(key)))) return;
		const prefixes = await this.postingPrefixes(conv, msg.text, true);
		const doc = await sealPage(this.aes, key, encoder.encode(JSON.stringify(msg)));
		const postings = await Promise.all(prefixes.map(async prefix => {
			const id = prefix + crypto.randomUUID();
			return [id, await sealPage(this.aes, id, encoder.encode(docId))] as const;
		}));
		const refs = await sealPage(this.aes, 'refs:' + key, encoder.encode(JSON.stringify(postings.map(([id]) => id))));
		signal?.throwIfAborted();
		await this.store.transaction('readwrite', async tx => {
			if (BigInt(msg.seq) <= BigInt(await tx.get<string>('floor:' + conv) ?? '-1') || await tx.get('deleted:' + key) || await tx.get(key)) return;
			tx.put(key, doc);
			tx.put('refs:' + key, { seq: msg.seq, refs });
			tx.put('index-version:' + conv, (await tx.get<number>('index-version:' + conv) ?? 0) + 1);
			for (const [id, page] of postings) tx.put(id, page);
		});
	}

	async search(conv: string | null, query: string, signal?: AbortSignal): Promise<SearchMessage[]> {
		if (conv == null) {
			const prefix = 'index-version:';
			const keys = await this.store.transaction('readonly', tx => tx.keys(prefix));
			const found: SearchMessage[] = [];
			for (const key of keys) {
				signal?.throwIfAborted();
				found.push(...await this.search(key.slice(prefix.length), query, signal));
			}
			return found;
		}
		const needle = fold(query);
		if (!needle) return [];
		const prefixes = await this.postingPrefixes(conv, needle, false);
		let candidates: string[] | undefined;
		for (const prefix of prefixes) {
			signal?.throwIfAborted();
			const postings = await this.store.transaction('readonly', async tx => Promise.all((await tx.keys(prefix)).map(async id => [id, await tx.get<Page>(id)] as const)));
			const hits = new Set(await Promise.all(postings.map(async ([id, page]) => decoder.decode(await openPage(this.aes, id, page!)))));
			candidates = candidates ? candidates.filter(id => hits.has(id)) : [...hits];
			if (!candidates.length) return [];
		}
		const root = this.docPrefix(conv);
		const docs = await this.store.transaction('readonly', async tx => {
			const keys = candidates ? candidates.map(id => root + id) : await tx.keys(root);
			return Promise.all(keys.map(async key => [key, await tx.get<Page>(key)] as const));
		});
		const matches: SearchMessage[] = [];
		for (const [key, page] of docs) {
			signal?.throwIfAborted();
			if (!page) continue;
			const doc: SearchMessage = JSON.parse(decoder.decode(await openPage(this.aes, key, page)));
			if (fold(doc.text).includes(needle)) matches.push(doc);
		}
		return matches.sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? 1 : -1);
	}

	async tombstone(conv: string, messageId: string, signal?: AbortSignal) {
		const key = this.docPrefix(conv) + await this.docId(conv, messageId);
		await this.remove(conv, { key }, signal);
	}

	pruneThrough(conv: string, throughSeq: string, signal?: AbortSignal) {
		return this.remove(conv, { throughSeq }, signal);
	}

	private async remove(conv: string, target: { key: string } | { throughSeq: string }, signal?: AbortSignal) {
		const versionKey = 'index-version:' + conv;
		// WebCrypto runs between transactions. Retry if another tab changes this
		// conversation before the encrypted reverse postings can be removed.
		for (let attempt = 0; attempt < 32; attempt++) {
			signal?.throwIfAborted();
			const snapshot = await this.store.transaction('readonly', async tx => {
				const version = await tx.get<number>(versionKey) ?? 0;
				const keys = 'key' in target ? [target.key] : await tx.keys(this.docPrefix(conv));
				const pages: [string, Page][] = [];
				for (const key of keys) {
					const row = await tx.get<{ seq: string; refs: Page }>('refs:' + key);
					if (row && ('key' in target || BigInt(row.seq) <= BigInt(target.throughSeq))) pages.push([key, row.refs]);
				}
				return { version, pages };
			});
			const removeKeys: string[] = [];
			for (const [key, page] of snapshot.pages) {
				signal?.throwIfAborted();
				const ids: string[] = JSON.parse(decoder.decode(await openPage(this.aes, 'refs:' + key, page)));
				removeKeys.push(key, 'refs:' + key, ...ids);
			}
			const committed = await this.store.transaction('readwrite', async tx => {
				if ((await tx.get<number>(versionKey) ?? 0) !== snapshot.version) return false;
				if ('key' in target) {
					tx.put('deleted:' + target.key, true);
				} else {
					if (BigInt(await tx.get<string>('floor:' + conv) ?? '-1') >= BigInt(target.throughSeq)) return true;
					tx.put('floor:' + conv, target.throughSeq);
				}
				for (const key of removeKeys) tx.remove(key);
				tx.put(versionKey, snapshot.version + 1);
				return true;
			});
			if (committed) return;
		}
		throw new Error('HEARTLINK_CONFLICT');
	}

	async setProgress(conv: string, progress: SearchProgress) {
		const id = 'progress:' + conv;
		const page = await sealPage(this.aes, id, encoder.encode(JSON.stringify(progress)));
		await this.store.transaction('readwrite', async tx => tx.put(id, page));
	}

	async progress(conv: string): Promise<SearchProgress> {
		const id = 'progress:' + conv;
		const [page, floor] = await this.store.transaction('readonly', async tx =>
			[await tx.get<Page>(id), await tx.get<string>('floor:' + conv)] as const);
		const value: SearchProgress = page ? JSON.parse(decoder.decode(await openPage(this.aes, id, page))) : { indexedThroughSeq: null, isIndexingOlder: false };
		if (floor && value.indexedThroughSeq && BigInt(value.indexedThroughSeq) <= BigInt(floor)) return { indexedThroughSeq: floor, isIndexingOlder: false };
		return value;
	}
}
