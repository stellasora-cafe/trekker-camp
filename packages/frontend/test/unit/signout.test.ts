/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { signout } from '@/signout.js';

const { reload, clear } = vi.hoisted(() => ({ reload: vi.fn(), clear: vi.fn() }));

vi.mock('@/i.js', () => ({ $i: { id: 'test-user', token: 'cs_fixture' } }));
vi.mock('@/os.js', () => ({ waiting: vi.fn() }));
vi.mock('@/preferences/utility.js', () => ({ cloudBackup: vi.fn() }));
vi.mock('@/store.js', () => ({ store: { s: {} } }));
vi.mock('@/utility/idb-proxy.js', () => ({ clear }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/unison-reload.js', () => ({ unisonReload: reload }));

afterEach(() => {
	vi.unstubAllGlobals();
});

test('a revoked session clears local data before reloading', async () => {
	const storage = { clear: vi.fn() };
	vi.stubGlobal('localStorage', storage);
	await signout({ revoked: true });
	expect(storage.clear).toHaveBeenCalledOnce();
	expect(clear).toHaveBeenCalledBefore(reload);
	expect(reload).toHaveBeenCalledWith('/');
});
