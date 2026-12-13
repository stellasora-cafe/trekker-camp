/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defineAsyncComponent, defineComponent, h } from 'vue';
import type { AsyncComponentLoader } from 'vue';
import type * as Misskey from 'misskey-js';
import { Nirax } from '@/lib/nirax.js';
import {
	createPageLoaders,
	preloadPageComponent,
	preloadResolvedRoute,
	registerPageLoader,
	resolveLoadedPageComponent,
} from '@/utility/route-preload.js';

const account = vi.hoisted(() => ({ current: { id: 'alice', token: 'cs_alice' } as { id: string; token: string } | null }));
const apiMock = vi.hoisted(() => vi.fn());

vi.mock('@/i.js', () => ({ get $i() { return account.current; } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: apiMock }));
vi.mock('@/pages/user/home.vue', () => ({ default: {} }));

import {
	clearNavigationPrefetchCache,
	consumePrefetchedNote,
	consumePrefetchedUser,
	getSeededNote,
	getSeededUserLite,
	prefetchPath,
	prefetchRouteChunk,
	scheduleIdleRoutePrefetch,
	seedNote,
	seedUserLite,
} from '@/utility/navigation-prefetch.js';
import { serverAvailable, serverUnavailable } from '@/utility/offline.js';

function makePage(target: ReturnType<typeof defineComponent>, loaderSpy?: ReturnType<typeof vi.fn<AsyncComponentLoader>>) {
	const rawLoader = loaderSpy ?? vi.fn<AsyncComponentLoader>(async () => ({ default: target }));
	const { asyncLoader, preload } = createPageLoaders(rawLoader, () => wrapper);
	const wrapper: ReturnType<typeof defineAsyncComponent> = defineAsyncComponent({ loader: asyncLoader });
	registerPageLoader(wrapper, preload);
	return { wrapper, rawLoader };
}

beforeEach(() => {
	account.current = { id: 'alice', token: 'cs_alice' };
	apiMock.mockReset();
	clearNavigationPrefetchCache();
	serverAvailable();
	Object.defineProperty(navigator, 'connection', {
		configurable: true,
		value: { saveData: false },
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	delete document.documentElement.dataset.campDesktop;
	serverAvailable();
});

describe('route chunk preloading', () => {
	test('resolves preloaded async page directly to its concrete component without duplicate loads', async () => {
		const Target = defineComponent({ name: 'TargetPage', setup: () => () => h('div', 'ok') });
		const { wrapper, rawLoader } = makePage(Target);

		expect(resolveLoadedPageComponent(wrapper)).toBe(wrapper);

		const loaded = await preloadPageComponent(wrapper);
		expect(loaded).toBe(Target);
		expect(resolveLoadedPageComponent(wrapper)).toBe(Target);

		await preloadPageComponent(wrapper);
		expect(rawLoader).toHaveBeenCalledTimes(1);
	});

	test('preloads both parent and nested child route chunks', async () => {
		const Parent = defineComponent({ name: 'ParentPage', setup: () => () => h('div') });
		const Child = defineComponent({ name: 'ChildPage', setup: () => () => h('div') });
		const parentPage = makePage(Parent);
		const childPage = makePage(Child);
		const Fallback = defineComponent({ setup: () => () => h('div') });

		const router = new Nirax([
			{
				path: '/settings',
				component: parentPage.wrapper,
				children: [
					{ path: '/profile', component: childPage.wrapper },
				],
			},
			{ path: '/:(*)', component: Fallback },
		], '/settings/profile', true, Fallback);

		await preloadResolvedRoute(router.resolve('/settings/profile'));
		expect(resolveLoadedPageComponent(parentPage.wrapper)).toBe(Parent);
		expect(resolveLoadedPageComponent(childPage.wrapper)).toBe(Child);
	});

	test('retries loading cleanly after a transient chunk error', async () => {
		const Target = defineComponent({ name: 'RetryPage', setup: () => () => h('div') });
		const spy = vi.fn<AsyncComponentLoader>()
			.mockRejectedValueOnce(new Error('network glitch'))
			.mockResolvedValueOnce({ default: Target });
		const { wrapper } = makePage(Target, spy);

		expect(await preloadPageComponent(wrapper)).toBeNull();
		expect(resolveLoadedPageComponent(wrapper)).toBe(wrapper);

		expect(await preloadPageComponent(wrapper)).toBe(Target);
		expect(resolveLoadedPageComponent(wrapper)).toBe(Target);
		expect(spy).toHaveBeenCalledTimes(2);
	});
});

describe('navigation entity seeding and prefetching', () => {
	test('seeds only the profile identity with normalized accounts and isolated viewers', () => {
		const identity: Misskey.entities.UserLite = {
			id: 'u1',
			username: 'Koha',
			host: 'Example.COM',
			name: 'Koha',
			avatarUrl: '/avatar.png',
			avatarBlurhash: null,
			avatarDecorations: [],
			isCat: true,
			emojis: {},
			onlineStatus: 'unknown',
		};
		const details = { ...identity, memo: 'private', description: 'profile', isFollowing: true };
		seedUserLite(details);
		expect(getSeededUserLite('koha', 'example.com')).toEqual(identity);
		expect(getSeededUserLite('koha', null)).toBeNull();

		account.current = { id: 'bob', token: 'cs_bob' };
		expect(getSeededUserLite('koha', 'example.com')).toBeNull();
		account.current = null;
		expect(getSeededUserLite('koha', 'example.com')).toBeNull();

		vi.useFakeTimers();
		seedUserLite({ ...identity, host: null });
		vi.advanceTimersByTime(60_001);
		expect(getSeededUserLite('koha', null)).toBeNull();
		seedUserLite({ ...identity, host: null });
		clearNavigationPrefetchCache();
		expect(getSeededUserLite('koha', null)).toBeNull();
	});

	test('seeds note, renote, and reply scoped to the active account', () => {
		const reply = { id: 'reply-1', text: 'parent' } as Misskey.entities.Note;
		const renote = { id: 'renote-1', text: 'quoted' } as Misskey.entities.Note;
		const note = { id: 'note-1', text: 'main', reply, renote } as Misskey.entities.Note;

		seedNote(note);
		expect(getSeededNote('note-1')).toBe(note);
		expect(getSeededNote('reply-1')).toBe(reply);
		expect(getSeededNote('renote-1')).toBe(renote);

		account.current = { id: 'bob', token: 'cs_bob' };
		expect(getSeededNote('note-1')).toBeNull();
	});

	test('deduplicates hover prefetch and hands off the in-flight response to the page', async () => {
		const NotePage = defineComponent({ name: 'NotePage', setup: () => () => h('div') });
		const UserPage = defineComponent({ name: 'UserPage', setup: () => () => h('div') });
		const Fallback = defineComponent({ setup: () => () => h('div') });
		const noteRoute = makePage(NotePage);
		const userRoute = makePage(UserPage);

		const router = new Nirax([
			{ name: 'note', path: '/notes/:noteId', component: noteRoute.wrapper },
			{ name: 'user', path: '/@:acct/:page?', component: userRoute.wrapper },
			{ path: '/:(*)', component: Fallback },
		], '/notes/init', true, Fallback);

		const notePayload = { id: 'n1', text: 'hello' } as Misskey.entities.Note;
		const userPayload = { id: 'u1', username: 'koha', host: null } as Misskey.entities.UserDetailed;
		apiMock
			.mockResolvedValueOnce(notePayload)
			.mockResolvedValueOnce(userPayload);

		prefetchPath(router, '/notes/n1');
		prefetchPath(router, '/notes/n1');
		expect(await consumePrefetchedNote('n1')).toBe(notePayload);
		expect(apiMock).toHaveBeenCalledTimes(1);
		expect(apiMock).toHaveBeenCalledWith('notes/show', { noteId: 'n1' });

		prefetchPath(router, '/@koha');
		prefetchPath(router, '/@koha');
		expect(await consumePrefetchedUser('koha', null)).toBe(userPayload);
		expect(apiMock).toHaveBeenCalledTimes(2);
		expect(apiMock).toHaveBeenLastCalledWith('users/show', { username: 'koha', host: null });
	});

	test('respects Save-Data and offline mode by skipping speculative prefetches', async () => {
		const Target = defineComponent({ name: 'SkippedPage', setup: () => () => h('div') });
		const page = makePage(Target);
		const Fallback = defineComponent({ setup: () => () => h('div') });
		const router = new Nirax([
			{ path: '/', component: Fallback },
			{ name: 'note', path: '/notes/:noteId', component: page.wrapper },
			{ path: '/:(*)', component: Fallback },
		], '/', true, Fallback);

		Object.defineProperty(navigator, 'connection', {
			configurable: true,
			value: { saveData: true },
		});
		prefetchPath(router, '/notes/n2');
		await prefetchRouteChunk(router, '/notes/n2');
		expect(page.rawLoader).not.toHaveBeenCalled();
		expect(apiMock).not.toHaveBeenCalled();

		Object.defineProperty(navigator, 'connection', {
			configurable: true,
			value: { saveData: false },
		});
		document.documentElement.dataset.campDesktop = 'true';
		serverUnavailable();
		prefetchPath(router, '/notes/n2');
		expect(page.rawLoader).not.toHaveBeenCalled();
		expect(apiMock).not.toHaveBeenCalled();
	});
});

describe('idle route prefetching', () => {
	test('waits for load, the boot grace period, and idle before fetching and loading routes', async () => {
		vi.useFakeTimers();
		vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
		const idleCallbacks: IdleRequestCallback[] = [];
		vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => idleCallbacks.push(callback));
		const page = makePage(defineComponent({ setup: () => () => h('div') }));
		const fallback = defineComponent({ setup: () => () => h('div') });
		const router = new Nirax([
			{ path: '/', component: fallback },
			{ path: '/search', component: page.wrapper },
			{ path: '/:(*)', component: fallback },
		], '/', true, fallback);
		const getPaths = vi.fn(async () => ['/search', '/search', 'https://example.com']);
		const idle = { didTimeout: false, timeRemaining: () => 50 };

		scheduleIdleRoutePrefetch(router, getPaths);
		await vi.advanceTimersByTimeAsync(6000);
		expect(idleCallbacks).toHaveLength(0);
		window.dispatchEvent(new Event('load'));
		await vi.advanceTimersByTimeAsync(2999);
		expect(idleCallbacks).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(getPaths).not.toHaveBeenCalled();
		idleCallbacks.shift()!(idle);
		await vi.advanceTimersByTimeAsync(0);
		expect(getPaths).toHaveBeenCalledOnce();
		expect(page.rawLoader).not.toHaveBeenCalled();
		idleCallbacks.shift()!(idle);
		await vi.advanceTimersByTimeAsync(0);
		expect(page.rawLoader).toHaveBeenCalledOnce();
		expect(idleCallbacks).toHaveLength(0);
	});

	test('checks Save-Data before resolving routes when boot runs after load', async () => {
		vi.useFakeTimers();
		vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
		vi.stubGlobal('requestIdleCallback', undefined);
		const connection = { saveData: false };
		Object.defineProperty(navigator, 'connection', { configurable: true, value: connection });
		const router = { resolve: vi.fn() };
		const getPaths = vi.fn(async () => ['/search']);

		scheduleIdleRoutePrefetch(router, getPaths);
		await vi.advanceTimersByTimeAsync(3000);
		expect(getPaths).not.toHaveBeenCalled();
		connection.saveData = true;
		await vi.advanceTimersByTimeAsync(250);
		expect(getPaths).not.toHaveBeenCalled();
		expect(router.resolve).not.toHaveBeenCalled();
	});
});
