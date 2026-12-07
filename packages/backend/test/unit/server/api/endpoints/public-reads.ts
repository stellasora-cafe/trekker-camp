/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import HashtagsEndpoint from '@/server/api/endpoints/hashtags/list.js';
import StatsEndpoint from '@/server/api/endpoints/stats.js';

afterEach(() => vi.useRealTimers());

test('concurrent statistics share one snapshot and refresh after expiry', async () => {
	vi.useFakeTimers();
	const count = vi.fn().mockResolvedValue(4);
	const getChart = vi.fn().mockResolvedValue({ local: { total: [2] }, remote: { total: [3] } });
	const endpoint = new StatsEndpoint(...[{ count }, { count }, { getChart }, { getChart }] as unknown as ConstructorParameters<typeof StatsEndpoint>);
	const read = () => endpoint.exec({}, null, null);
	const [a, b] = await Promise.all([read(), read()]);
	expect(a).toEqual(b);
	expect(a.usersCount).toBe(5);
	expect(count).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(1001);
	await read();
	expect(count).toHaveBeenCalledTimes(4);
});

test('hashtag rankings isolate query variants and expire', async () => {
	vi.useFakeTimers();
	const builder = {
		andWhere: vi.fn(), orderBy: vi.fn(), select: vi.fn(),
		limit: vi.fn().mockReturnThis(), getMany: vi.fn().mockResolvedValue([]),
	};
	const repository = { createQueryBuilder: () => builder };
	const endpoint = new HashtagsEndpoint(...[repository, { packMany: async (rows: unknown[]) => rows }] as unknown as ConstructorParameters<typeof HashtagsEndpoint>);
	const read = (params: object) => endpoint.exec({ sort: '+mentionedUsers', ...params }, null, null);
	try {
		await Promise.all([read({}), read({})]);
		await read({ limit: 5 });
		await read({ attachedToUserOnly: true });
		await read({ sort: '-mentionedUsers' });
		builder.getMany.mockResolvedValueOnce([{ name: 'local' }]);
		expect(await read({ attachedToLocalUserOnly: true })).toEqual([{ name: 'local' }]);
		builder.getMany.mockRejectedValueOnce(new Error('temporary database error'));
		await expect(read({ attachedToRemoteUserOnly: true })).rejects.toThrow('temporary database error');
		builder.getMany.mockResolvedValueOnce([{ name: 'remote' }]);
		expect(await read({ attachedToRemoteUserOnly: true })).toEqual([{ name: 'remote' }]);
		expect(await read({ attachedToLocalUserOnly: true })).toEqual([{ name: 'local' }]);
		expect(builder.getMany).toHaveBeenCalledTimes(7);
		await vi.advanceTimersByTimeAsync(1001);
		await read({});
		expect(builder.getMany).toHaveBeenCalledTimes(8);
	} finally {
		endpoint.onApplicationShutdown();
	}
});
