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

import {
	clearNavigationPrefetchCache,
	consumePrefetchedNote,
	consumePrefetchedUser,
	getSeededNote,
	prefetchPath,
	prefetchRouteChunk,
	seedNote,
} from '@/utility/navigation-prefetch.js';
import { serverAvailable, serverUnavailable } from '@/utility/offline.js';

function makePage(target: ReturnType<typeof defineComponent>, loaderSpy?: ReturnType<typeof vi.fn<AsyncComponentLoader>>) {
	let wrapper: ReturnType<typeof defineAsyncComponent>;
	const rawLoader = loaderSpy ?? vi.fn<AsyncComponentLoader>(async () => ({ default: target }));
	const { asyncLoader, preload } = createPageLoaders(rawLoader, () => wrapper);
	wrapper = defineAsyncComponent({ loader: asyncLoader });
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
