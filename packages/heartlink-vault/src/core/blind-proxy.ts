/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { BodyLimitExceeded, readBodyBytes, reply, route } from './protocol.js';
import type { NodeId } from '@trekker-camp/heartlink-crypto';

export function createVaultBlindProxyHandler(upstream: Record<NodeId, string>, transport: typeof fetch = fetch) {
	return async (request: Request) => {
		const target = route(request.url);
		if (!target) return reply(null, 404);
		const freshness = target.action === 'witness/freshness';
		if (request.method !== (freshness ? 'GET' : 'POST')) return reply(null, 405);
		const headers = new Headers();
		const nominated = new Set((request.headers.get('connection') ?? '').toLowerCase().split(',').map(h => h.trim()));
		for (const key of ['content-type', 'x-heartlink-user']) {
			const value = request.headers.get(key);
			if (value && !nominated.has(key)) headers.set(key, value);
		}
		const url = new URL(new URL(request.url).pathname, upstream[target.node]);
		try {
			const init = { method: request.method, body: request.body ? await readBodyBytes(request) : null, headers, signal: request.signal, redirect: 'manual' as const, duplex: 'half' };
			const response = await transport(new Request(url, init));
			if (response.status >= 300 && response.status < 400) return reply(null, 502);
			const output = new Headers();
			for (const key of ['content-type', 'cache-control', 'retry-after']) {
				const value = response.headers.get(key);
				if (value) output.set(key, value);
			}
			return new Response(response.body, { headers: output, status: response.status, statusText: response.statusText });
		} catch (error) {
			return reply(null, error instanceof BodyLimitExceeded ? 413 : 502);
		}
	};
}
