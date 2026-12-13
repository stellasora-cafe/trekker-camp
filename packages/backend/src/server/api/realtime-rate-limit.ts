/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type Limiter from 'ratelimiter';
import type { RedisOptions } from 'ioredis';

export function createRealtimeRateLimiter(origin: string | undefined, secret: string | undefined, redis: Pick<RedisOptions, 'keyPrefix' | 'db'>) {
	if (!origin) return undefined;
	let endpoint: URL;
	try {
		endpoint = new URL('/ratelimit/check', origin);
		if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return undefined;
	} catch {
		return undefined;
	}
	const headers = secret ? { 'x-camp-internal-secret': secret } : {};
	const keyPrefix = (redis.keyPrefix ?? '') + 'limit:';
	const db = String(redis.db ?? 0);

	return async ({ id, max, duration }: Limiter.LimiterOption): Promise<Limiter.LimiterInfo | null> => {
		if (!max || !duration || !Number.isSafeInteger(max) || !Number.isSafeInteger(duration) || max < 1 || duration < 1) return null;
		const url = new URL(endpoint);
		url.search = new URLSearchParams({ key: keyPrefix + id, limit: String(max), durationMs: String(duration), db }).toString();
		try {
			const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(50) });
			await response.body?.cancel();
			if (response.status !== 200 && response.status !== 429) return null;
			const remainingText = response.headers.get('x-ratelimit-remaining');
			const resetText = response.headers.get('x-ratelimit-reset-ms');
			if (!remainingText || !resetText) return null;
			const remaining = Number(remainingText);
			const resetMs = Number(resetText);
			if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > max
				|| !Number.isSafeInteger(resetMs) || resetMs <= 0
				|| (remaining === 0) !== (response.status === 429)) return null;
			return { remaining, resetMs, reset: Math.floor(resetMs / 1000), total: max };
		} catch {
			return null;
		}
	};
}
