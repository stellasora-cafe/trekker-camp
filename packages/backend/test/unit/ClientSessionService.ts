/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClientSessionService } from '@/core/ClientSessionService.js';
import { MemoryKVCache } from '@/misc/cache.js';
import type { MiClientSession } from '@/models/ClientSession.js';
import type { MiLocalUser } from '@/models/User.js';

const validToken = `cs_${'A'.repeat(43)}`;
const tokenHash = createHash('sha256').update(validToken).digest('hex');

function createHarness() {
	const redisForSub = new EventEmitter();
	const localUserByIdCache = new MemoryKVCache<MiLocalUser>(60_000, 100);
	const sessionRow: MiClientSession = {
		id: 'sess-1',
		tokenHash,
		userId: 'user-1',
		kind: 'web',
		name: 'Browser',
		platform: 'web',
		createdAt: new Date(Date.now() - 120_000),
		lastActiveAt: new Date(Date.now() - 120_000),
		ip: '127.0.0.1',
		userAgent: 'test',
		user: null,
	};
	const userRow = {
		id: 'user-1',
		host: null,
		isSuspended: false,
		isDeleted: false,
	} as unknown as MiLocalUser;

	const sessionsRepo = {
		findOneBy: vi.fn(async () => sessionRow),
		update: vi.fn(async () => ({ affected: 1 })),
		delete: vi.fn(async () => ({ affected: 1 })),
		create: vi.fn((x: unknown) => x),
		insert: vi.fn(async () => ({})),
	};
	const usersRepo = {
		findOneBy: vi.fn(async () => userRow),
	};
	const globalEventService = {
		publishInternalEvent: vi.fn(),
	};

	const service = new ClientSessionService(
		sessionsRepo as any,
		usersRepo as any,
		{} as any,
		redisForSub as any,
		{ url: 'https://camp.example' } as any,
		{ localUserByIdCache } as any,
		{ gen: () => 'sess-new' } as any,
		globalEventService as any,
	);

	return {
		service,
		redisForSub,
		localUserByIdCache,
		sessionsRepo,
		usersRepo,
		globalEventService,
		sessionRow,
	};
}

describe('ClientSessionService caching & invalidation', () => {
	const disposables: Array<() => void> = [];

	afterEach(() => {
		for (const dispose of disposables.splice(0)) {
			dispose();
		}
	});

	test('caches session & user lookups and throttles lastActiveAt updates', async () => {
		const h = createHarness();
		disposables.push(() => {
			h.service.onApplicationShutdown();
			h.localUserByIdCache.dispose();
		});

		const first = await h.service.authenticate(validToken, 'web');
		expect(first?.session.id).toBe('sess-1');
		expect(first?.user.id).toBe('user-1');
		expect(h.sessionsRepo.findOneBy).toHaveBeenCalledTimes(1);
		expect(h.usersRepo.findOneBy).toHaveBeenCalledTimes(1);
		// Initial lastActiveAt was 120s ago -> triggers one throttled background UPDATE
		expect(h.sessionsRepo.update).toHaveBeenCalledTimes(1);

		const second = await h.service.authenticate(validToken, 'web');
		expect(second?.session.id).toBe('sess-1');
		// Served completely from memory cache without repeating SELECT or UPDATE
		expect(h.sessionsRepo.findOneBy).toHaveBeenCalledTimes(1);
		expect(h.usersRepo.findOneBy).toHaveBeenCalledTimes(1);
		expect(h.sessionsRepo.update).toHaveBeenCalledTimes(1);
	});

	test('evicts cached session on revoke() and cross-worker Redis revocation', async () => {
		const h = createHarness();
		disposables.push(() => {
			h.service.onApplicationShutdown();
			h.localUserByIdCache.dispose();
		});

		expect(await h.service.authenticate(validToken, 'web')).not.toBeNull();
		expect(h.sessionsRepo.findOneBy).toHaveBeenCalledTimes(1);

		// Simulate cross-worker Redis pubsub revocation
		h.sessionsRepo.findOneBy.mockResolvedValueOnce(null as any);
		h.redisForSub.emit('message', 'camp.example', JSON.stringify({
			channel: 'internal',
			message: {
				type: 'clientSessionRevoked',
				body: { userId: 'user-1', sessionId: 'sess-1' },
			},
		}));

		expect(await h.service.authenticate(validToken, 'web')).toBeNull();
		expect(h.sessionsRepo.findOneBy).toHaveBeenCalledTimes(2);
	});

	test('evicts cached session immediately when revoke() is called locally', async () => {
		const h = createHarness();
		disposables.push(() => {
			h.service.onApplicationShutdown();
			h.localUserByIdCache.dispose();
		});

		expect(await h.service.authenticate(validToken, 'web')).not.toBeNull();
		h.sessionsRepo.findOneBy.mockResolvedValueOnce(null as any);

		await h.service.revoke('user-1', 'sess-1');
		expect(await h.service.authenticate(validToken, 'web')).toBeNull();
		expect(h.sessionsRepo.findOneBy).toHaveBeenCalledTimes(2);
	});

	test('bypasses session cache for accounts queued for deletion so physical delete revokes immediately', async () => {
		const h = createHarness();
		disposables.push(() => {
			h.service.onApplicationShutdown();
			h.localUserByIdCache.dispose();
		});
		h.usersRepo.findOneBy.mockResolvedValue({
			id: 'user-1',
			host: null,
			isSuspended: false,
			isDeleted: true,
		} as any);

		expect(await h.service.authenticate(validToken, 'web')).not.toBeNull();

		// Simulate physical DB cascade delete without Redis pubsub event
		h.sessionsRepo.findOneBy.mockResolvedValueOnce(null as any);
		expect(await h.service.authenticate(validToken, 'web')).toBeNull();
	});
});
