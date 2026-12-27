/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveLocalQr } from '@/utility/resolve-local-qr.js';

const api = vi.hoisted(() => vi.fn());
vi.mock('@@/js/config.js', () => ({ url: 'https://camp.test' }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: api }));

describe('resolveLocalQr', () => {
	beforeEach(() => {
		api.mockReset();
	});

	test.each([
		['/users/abc123', { userId: 'abc123' }],
		['/@Camp_7/?from=qr#profile', { username: 'Camp_7' }],
	] as const)('loads local profiles from %s', async (path, params) => {
		const user = { id: 'abc123', host: null };
		api.mockResolvedValue(user);
		expect(await resolveLocalQr('https://camp.test' + path)).toEqual({ type: 'user', object: user });
		expect(api).toHaveBeenCalledExactlyOnceWith('users/show', params);
	});

	test('loads the note linked on a shared image', async () => {
		const note = { id: 'note123' };
		api.mockResolvedValue(note);
		expect(await resolveLocalQr('https://camp.test/notes/note123?from=qr')).toEqual({ type: 'note', object: note });
		expect(api).toHaveBeenCalledExactlyOnceWith('notes/show', { noteId: 'note123' });
	});

	test('keeps raw text, unrelated routes and untrusted links out of the lookup API', async () => {
		for (const value of [
			'hello', '/notes/abc', 'https://elsewhere.test/notes/abc', 'https://camp.test.other/users/abc',
			'https://camp.test@other.test/users/abc', 'https://other.test@camp.test/users/abc',
			'http://camp.test/@alice', 'https://camp.test:8443/notes/abc', 'https://camp.test/@alice@other.test',
			'https://camp.test/users/abc%2Fdef', 'https://camp.test/notes/abc/details', 'https://camp.test/qr',
		]) {
			expect(await resolveLocalQr(value)).toBeNull();
		}
		expect(api).not.toHaveBeenCalled();
	});

	test('leaves hidden or unavailable results in the raw tab', async () => {
		api.mockResolvedValueOnce({ id: 'abc', isHidden: true });
		api.mockRejectedValueOnce(new Error('offline'));
		api.mockRejectedValueOnce({ code: 'NO_SUCH_USER' });
		expect(await resolveLocalQr('https://camp.test/notes/abc')).toBeNull();
		expect(await resolveLocalQr('https://camp.test/users/abc')).toBeNull();
		expect(await resolveLocalQr('https://camp.test/@alice')).toBeNull();
	});
});
