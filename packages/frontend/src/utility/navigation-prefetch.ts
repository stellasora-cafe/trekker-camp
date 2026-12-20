/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import type { PathResolvedResult, RouteDef } from '@/lib/nirax.js';
import { $i } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { globalEvents } from '@/events.js';
import { offline } from '@/utility/offline.js';
import { preloadResolvedRoute } from '@/utility/route-preload.js';

type RouteResolver = {
	resolve(fullPath: string): PathResolvedResult | null;
};

type CacheEntry<T> = {
	value: T;
	savedAt: number;
};

type PrefetchEntry<T> = {
	promise: Promise<T>;
	startedAt: number;
	settled: boolean;
};

const NOTE_SEED_TTL_MS = 60_000;
const NOTE_SEED_MAX = 120;
const PREFETCH_TTL_MS = 10_000;
const PREFETCH_MAX = 60;

const noteSeeds = new Map<string, CacheEntry<Misskey.entities.Note>>();
const userLiteSeeds = new Map<string, CacheEntry<Misskey.entities.UserLite>>();
const notePrefetches = new Map<string, PrefetchEntry<Misskey.entities.Note>>();
const userPrefetches = new Map<string, PrefetchEntry<Misskey.entities.UserDetailed>>();

globalEvents.on('noteEdited', note => {
	// Old previews may also contain the edited post as a quote or a reply target.
	notePrefetches.clear();
	noteSeeds.clear();
	seedNote(note);
});

function accountScope(): string {
	return $i?.id ?? 'guest';
}

function scopedKey(key: string): string {
	return `${accountScope()}:${key}`;
}

function normalizeUserKey(username: string, host: string | null | undefined): string {
	return scopedKey(`${username.toLowerCase()}@${(host ?? '').toLowerCase()}`);
}

function pruneMap<T>(map: Map<string, T>, maxSize: number): void {
	while (map.size > maxSize) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

export function shouldSkipSpeculativePrefetch(): boolean {
	if (offline.value || navigator.onLine === false) return true;
	const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
	if (conn?.saveData === true) return true;
	return false;
}

export function seedNote(note: Misskey.entities.Note | null | undefined): void {
	if (note == null || typeof note.id !== 'string') return;
	const key = scopedKey(note.id);
	noteSeeds.delete(key);
	noteSeeds.set(key, { value: note, savedAt: Date.now() });
	pruneMap(noteSeeds, NOTE_SEED_MAX);

	if (note.renote && typeof note.renote.id === 'string') {
		const renoteKey = scopedKey(note.renote.id);
		noteSeeds.delete(renoteKey);
		noteSeeds.set(renoteKey, { value: note.renote, savedAt: Date.now() });
		pruneMap(noteSeeds, NOTE_SEED_MAX);
	}
	if (note.reply && typeof note.reply.id === 'string') {
		const replyKey = scopedKey(note.reply.id);
		noteSeeds.delete(replyKey);
		noteSeeds.set(replyKey, { value: note.reply, savedAt: Date.now() });
		pruneMap(noteSeeds, NOTE_SEED_MAX);
	}
}

export function getSeededNote(noteId: string): Misskey.entities.Note | null {
	const key = scopedKey(noteId);
	const entry = noteSeeds.get(key);
	if (!entry) return null;
	if (Date.now() - entry.savedAt > NOTE_SEED_TTL_MS) {
		noteSeeds.delete(key);
		return null;
	}
	return entry.value;
}

export function seedUserLite(user: Misskey.entities.UserLite): void {
	const key = normalizeUserKey(user.username, user.host);
	// A structurally compatible UserDetailed must not bring its private fields into the seed.
	const { id, username, host, name, avatarUrl, avatarBlurhash, avatarDecorations, isCat, emojis, onlineStatus } = user;
	userLiteSeeds.delete(key);
	userLiteSeeds.set(key, {
		value: { id, username, host, name, avatarUrl, avatarBlurhash, avatarDecorations, isCat, emojis, onlineStatus },
		savedAt: Date.now(),
	});
	pruneMap(userLiteSeeds, NOTE_SEED_MAX);
}

export function getSeededUserLite(username: string, host: string | null): Misskey.entities.UserLite | null {
	const key = normalizeUserKey(username, host);
	const entry = userLiteSeeds.get(key);
	if (!entry) return null;
	if (Date.now() - entry.savedAt > NOTE_SEED_TTL_MS) {
		userLiteSeeds.delete(key);
		return null;
	}
	return entry.value;
}

export function prefetchNote(noteId: string): void {
	if (!noteId || shouldSkipSpeculativePrefetch()) return;
	const key = scopedKey(noteId);
	const existing = notePrefetches.get(key);
	const now = Date.now();
	if (existing && now - existing.startedAt < PREFETCH_TTL_MS) return;

	const entry: PrefetchEntry<Misskey.entities.Note> = {
		promise: misskeyApi('notes/show', { noteId }).then((note) => {
			entry.settled = true;
			if (notePrefetches.get(key) === entry) seedNote(note);
			return note;
		}),
		startedAt: now,
		settled: false,
	};
	entry.promise.catch(() => {
		if (notePrefetches.get(key) === entry) {
			notePrefetches.delete(key);
		}
	});
	notePrefetches.delete(key);
	notePrefetches.set(key, entry);
	pruneMap(notePrefetches, PREFETCH_MAX);
}

export function consumePrefetchedNote(noteId: string): Promise<Misskey.entities.Note> {
	const key = scopedKey(noteId);
	const existing = notePrefetches.get(key);
	if (existing && Date.now() - existing.startedAt < PREFETCH_TTL_MS) {
		notePrefetches.delete(key);
		return existing.promise;
	}
	notePrefetches.delete(key);
	return misskeyApi('notes/show', { noteId }).then((note) => {
		seedNote(note);
		return note;
	});
}

export function prefetchUserByAcct(acct: string): void {
	if (!acct || shouldSkipSpeculativePrefetch()) return;
	const { username, host } = Misskey.acct.parse(acct);
	if (!username) return;
	const key = normalizeUserKey(username, host);
	const existing = userPrefetches.get(key);
	const now = Date.now();
	if (existing && now - existing.startedAt < PREFETCH_TTL_MS) return;

	const entry: PrefetchEntry<Misskey.entities.UserDetailed> = {
		promise: misskeyApi('users/show', { username, host }).then((user) => {
			entry.settled = true;
			return user;
		}),
		startedAt: now,
		settled: false,
	};
	entry.promise.catch(() => {
		if (userPrefetches.get(key) === entry) {
			userPrefetches.delete(key);
		}
	});
	userPrefetches.delete(key);
	userPrefetches.set(key, entry);
	pruneMap(userPrefetches, PREFETCH_MAX);
}

export function consumePrefetchedUser(username: string, host: string | null): Promise<Misskey.entities.UserDetailed> {
	const key = normalizeUserKey(username, host);
	const existing = userPrefetches.get(key);
	if (existing && Date.now() - existing.startedAt < PREFETCH_TTL_MS) {
		userPrefetches.delete(key);
		return existing.promise;
	}
	userPrefetches.delete(key);
	return misskeyApi('users/show', { username, host });
}

export function loadUserHome() {
	return import('@/pages/user/home.vue');
}

function resolveWithSingleRedirect(router: RouteResolver, fullPath: string): PathResolvedResult | null {
	const resolved = router.resolve(fullPath);
	if (resolved == null) return null;
	if ('redirect' in resolved.route) {
		const target = typeof resolved.route.redirect === 'function'
			? resolved.route.redirect(resolved.props)
			: resolved.route.redirect;
		if (target && target.startsWith('/')) {
			return router.resolve(target);
		}
		return null;
	}
	return resolved;
}

export function prefetchRouteChunk(router: RouteResolver, fullPath: string): Promise<void> {
	if (!fullPath || !fullPath.startsWith('/') || shouldSkipSpeculativePrefetch()) {
		return Promise.resolve();
	}
	const resolved = resolveWithSingleRedirect(router, fullPath);
	if (resolved == null) return Promise.resolve();
	if (resolved.route.loginRequired && !$i) return Promise.resolve();
	if (resolved.route.path === '/:(*)') return Promise.resolve();
	return preloadResolvedRoute(resolved);
}

export function prefetchPath(router: RouteResolver, fullPath: string): void {
	if (!fullPath || !fullPath.startsWith('/') || shouldSkipSpeculativePrefetch()) return;
	const resolved = resolveWithSingleRedirect(router, fullPath);
	if (resolved == null) return;
	if (resolved.route.loginRequired && !$i) return;
	if (resolved.route.path === '/:(*)') return;

	void preloadResolvedRoute(resolved);

	const route: RouteDef = resolved.route;
	if (route.name === 'note') {
		const noteId = resolved.props.get('noteId');
		if (typeof noteId === 'string' && noteId.length > 0 && !getSeededNote(noteId)) {
			prefetchNote(noteId);
		}
	} else if (route.name === 'user') {
		const acct = resolved.props.get('acct');
		if (typeof acct === 'string' && acct.length > 0) {
			prefetchUserByAcct(acct);
		}
		const page = resolved.props.get('page');
		if (page == null || page === 'home') void loadUserHome().catch(() => {});
	}
}

export function scheduleIdleRoutePrefetch(router: RouteResolver, getPaths: () => Promise<readonly string[]>): void {
	const runWhenIdle = (run: () => void) => {
		if (typeof window.requestIdleCallback === 'function') {
			window.requestIdleCallback(run);
		} else {
			window.setTimeout(run, 250);
		}
	};

	const startAfterLoad = () => {
		window.setTimeout(() => runWhenIdle(() => {
			if (shouldSkipSpeculativePrefetch()) return;
			void getPaths().then(paths => {
				const remaining = [...new Set(paths.filter(path => path.startsWith('/')))];
				let index = 0;
				const runNext = () => {
					if (shouldSkipSpeculativePrefetch()) return;
					void prefetchRouteChunk(router, remaining[index++]!).finally(() => {
						if (index < remaining.length) runWhenIdle(runNext);
					});
				};
				if (remaining.length > 0) runWhenIdle(runNext);
			}).catch(() => {});
		}), 3000);
	};

	if (window.document.readyState === 'complete') startAfterLoad();
	else window.addEventListener('load', startAfterLoad, { once: true });
}

export function clearNavigationPrefetchCache(): void {
	noteSeeds.clear();
	userLiteSeeds.clear();
	notePrefetches.clear();
	userPrefetches.clear();
}
