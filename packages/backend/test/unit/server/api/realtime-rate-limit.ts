/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoggerService } from '@/core/LoggerService.js';
import { RateLimiterService } from '@/server/api/RateLimiterService.js';

function setup() {
	const exec = vi.fn((callback: (err: Error | null, res: unknown[]) => void) => {
		const now = Date.now() * 1000;
		callback(null, [[null, 0], [null, 0], [null, 1], [null, [String(now)]], [null, []]]);
	});
	const multi = vi.fn(() => ({ exec }));
	const redis = { options: { db: 9, keyPrefix: 'camp:' }, multi } as unknown as Redis;
	const logger = { getLogger: () => ({ debug: vi.fn() }) } as unknown as LoggerService;
	return { service: new RateLimiterService(redis, logger), multi };
}

const rule = { key: 'writes', duration: 60_000, max: 10, minInterval: 250 };
const resetMs = 1_920_000_000_500;

async function listen(handler: RequestListener) {
	const server = createServer(handler);
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => new Promise<void>(resolve => {
			server.close(() => resolve());
			server.closeAllConnections();
		}),
	};
}

describe('optional realtime rate limit offload', () => {
	afterEach(() => vi.unstubAllEnvs());

	it('takes the original Redis path when the URL is unset and preserves the development bypass', async () => {
		vi.stubEnv('CAMP_REALTIME_GO_URL', undefined);
		const { service, multi } = setup();
		expect(await service.limit(rule, 'alice')).toBeNull();
		expect(multi).not.toHaveBeenCalled();
		expect(await service.limit(rule, 'alice', 1, true)).toBeNull();
		expect(multi).toHaveBeenCalledTimes(2);
		expect(multi.mock.calls[0]).toEqual([expect.arrayContaining([['pexpire', 'limit:alice:writes:min', 250]])]);
	});

	it('uses the shared Redis namespace, millisecond windows and edge decisions', async () => {
		const requests: URL[] = [];
		const keys: (string | string[] | undefined)[] = [];
		const server = await listen((req, res) => {
			const url = new URL(req.url!, 'http://127.0.0.1');
			requests.push(url);
			keys.push(req.headers['x-camp-internal-secret']);
			const short = url.searchParams.get('key')?.endsWith(':min');
			res.writeHead(short ? 200 : 429, {
				'x-ratelimit-remaining': short ? '1' : '0',
				'x-ratelimit-reset-ms': String(resetMs),
			}).end();
		});
		try {
			vi.stubEnv('CAMP_REALTIME_GO_URL', server.url);
			vi.stubEnv('CAMP_INTERNAL_AUTH_SECRET', 'internal');
			const { service, multi } = setup();
			const result = await service.limit(rule, 'alice', 2, true);
			expect(result).toEqual({ code: 'RATE_LIMIT_EXCEEDED', info: { remaining: 0, total: 5, resetMs, reset: Math.floor(resetMs / 1000) } });
			expect(multi).not.toHaveBeenCalled();
			expect(keys).toEqual(['internal', 'internal']);
			expect(requests.map(url => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
				['/ratelimit/check', { key: 'camp:limit:alice:writes:min', durationMs: '500', limit: '1', db: '9' }],
				['/ratelimit/check', { key: 'camp:limit:alice:writes', durationMs: '60000', limit: '5', db: '9' }],
			]);
		} finally {
			await server.close();
		}
	});

	it.each(['error', 'timeout', 'malformed', 'unreachable'])('falls back to Redis for %s', async mode => {
		const server = await listen((_req, res) => {
			if (mode === 'error') res.writeHead(503).end();
			if (mode === 'malformed') res.writeHead(200).end();
		});
		try {
			if (mode === 'unreachable') await server.close();
			vi.stubEnv('CAMP_REALTIME_GO_URL', server.url);
			const { service, multi } = setup();
			expect(await service.limit({ key: rule.key, duration: rule.duration, max: rule.max }, 'alice', 1, true)).toBeNull();
			expect(multi).toHaveBeenCalledOnce();
		} finally {
			if (mode !== 'unreachable') await server.close();
		}
	});
});
