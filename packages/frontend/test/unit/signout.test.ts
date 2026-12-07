/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { signout } from '@/signout.js';

const { reload, wipe } = vi.hoisted(() => ({ reload: vi.fn(), wipe: vi.fn() }));

vi.mock('@/i.js', () => ({ $i: { id: 'test-user', token: 'cs_fixture' } }));
vi.mock('@/os.js', () => ({ waiting: vi.fn() }));
vi.mock('@/preferences/utility.js', () => ({ cloudBackup: vi.fn() }));
vi.mock('@/store.js', () => ({ store: { s: {} } }));
vi.mock('@/utility/idb-proxy.js', () => ({ clear: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/unison-reload.js', () => ({ unisonReload: reload }));
vi.mock('@/utility/heartlink/idb-store.js', () => ({
	pendingWipes: () => ['heartlink-pending-wipe:fixture'],
	wipeAccountDatabase: wipe,
}));
vi.mock('@/utility/heartlink/runtime.js', () => {
	throw new Error('Heartlink chunk is unavailable');
});

afterEach(() => {
	vi.unstubAllGlobals();
});

test('signing out with an unavailable Heartlink chunk locks other tabs and wipes before reloading', async () => {
	const send = vi.fn();
	const closeChannel = vi.fn();
	const openChannel = vi.fn();
	vi.stubGlobal('BroadcastChannel', class {
		constructor(name: string) {
			openChannel(name);
		}

		postMessage = send;
		close = closeChannel;
	});
	const storage = Object.create({
		removeItem(this: Record<string, string>, key: string) { delete this[key]; },
	}) as Record<string, string>;
	storage.account = 'test-user';
	vi.stubGlobal('localStorage', storage);
	wipe.mockImplementation(async () => {
		expect(reload).not.toHaveBeenCalled();
		storage['heartlink-pending-wipe:fixture'] = '1';
	});

	await signout({ revoked: true });

	expect(openChannel).toHaveBeenCalledWith('heartlink-session');
	expect(send).toHaveBeenCalledWith({ type: 'lock', userId: 'test-user' });
	expect(closeChannel).toHaveBeenCalledOnce();
	expect(wipe).toHaveBeenCalledWith(window.location.origin, 'test-user');
	expect(storage.account).toBeUndefined();
	expect(storage['heartlink-pending-wipe:fixture']).toBe('1');
	expect(reload).toHaveBeenCalledWith('/');
});
