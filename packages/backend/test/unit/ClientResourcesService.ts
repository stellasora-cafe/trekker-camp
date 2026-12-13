/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import type * as Redis from 'ioredis';
import type { Config } from '@/config.js';
import { ClientResourcesService } from '@/core/ClientResourcesService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { LoggerService } from '@/core/LoggerService.js';
import type Logger from '@/logger.js';

describe('Client resource updates', () => {
	it('publishes changed public paths and a shared revision without a restart', async () => {
		const rootDir = await mkdtemp(join(tmpdir(), 'camp-resources-'));
		const assets = join(rootDir, 'packages/frontend/assets/camp');
		await mkdir(assets, { recursive: true });
		await mkdir(join(rootDir, 'packages/backend/assets'), { recursive: true });
		const redis = mockDeep<Redis.Redis>();
		let revision = 0;
		redis.get.mockImplementation(async () => String(revision));
		redis.incr.mockImplementation(async () => ++revision);
		const events = mockDeep<GlobalEventService>();
		const logger = mockDeep<LoggerService>();
		const resourceLogger = mockDeep<Logger>();
		logger.getLogger.mockReturnValue(resourceLogger);
		const subscriber = new EventEmitter();
		const service = new ClientResourcesService({ rootDir } as Config, redis, subscriber as unknown as Redis.Redis, events, logger);
		try {
			service.watch();
			await expect.poll(() => revision, { timeout: 5000 }).toBeGreaterThan(0);
			const initial = (await service.snapshot()).revision;
			await writeFile(join(assets, 'logo test.svg'), '<svg/>');
			await expect.poll(() => events.publishBroadcastStream.mock.calls, { timeout: 5000 }).toEqual(expect.arrayContaining([
				['clientResourcesUpdated', { revision: expect.any(String), paths: ['/client-assets/camp/logo%20test.svg'] }],
			]));
			expect((await service.snapshot()).revision).not.toBe(initial);
			expect(resourceLogger.error).not.toHaveBeenCalled();
		} finally {
			await service.onApplicationShutdown();
			await rm(rootDir, { recursive: true, force: true });
		}
	});
	it('coalesces reads, keeps a published revision ahead of an old GET, and unsubscribes', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		vi.useFakeTimers();
		const redis = mockDeep<Redis.Redis>();
		const subscriber = new EventEmitter();
		const service = new ClientResourcesService({} as Config, redis, subscriber as unknown as Redis.Redis, mockDeep<GlobalEventService>(), mockDeep<LoggerService>());
		try {
			let finish!: (revision: string) => void;
			redis.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
			const first = service.snapshot();
			const second = service.snapshot();
			expect(redis.get).toHaveBeenCalledTimes(1);

			const publish = (revision: string) => subscriber.emit('message', 'host', JSON.stringify({
				channel: 'broadcast', message: { type: 'clientResourcesUpdated', body: { revision } },
			}));
			publish('10');
			publish('9');
			finish('8');

			await expect(first).resolves.toEqual({ revision: '10' });
			await expect(second).resolves.toEqual({ revision: '10' });
			await expect(service.snapshot()).resolves.toEqual({ revision: '10' });
			expect(redis.get).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(1001);
			redis.get.mockResolvedValueOnce('11');
			await expect(service.snapshot()).resolves.toEqual({ revision: '11' });
			expect(redis.get).toHaveBeenCalledTimes(2);
		} finally {
			await service.onApplicationShutdown();
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
		expect(subscriber.listenerCount('message')).toBe(0);
	});
});
