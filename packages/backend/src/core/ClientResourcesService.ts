/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { relative, resolve, sep } from 'node:path';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { FSWatcher } from 'chokidar';
import type * as Redis from 'ioredis';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { MemorySingleCache } from '@/misc/cache.js';
import { GlobalEventService } from './GlobalEventService.js';
import { LoggerService } from './LoggerService.js';

@Injectable()
export class ClientResourcesService implements OnApplicationShutdown {
	private watcher: FSWatcher | null = null;
	private timer: NodeJS.Timeout | null = null;
	private paths = new Set<string>();
	private refreshAll = false;
	private readonly cacheEnabled = process.env.NODE_ENV !== 'test';
	private readonly revisionKey = 'clientResourcesRevision';
	private readonly cachedSnapshot = new MemorySingleCache<{ revision: string }>(1000);
	private latestSnapshot: { revision: string } | undefined;
	private pendingSnapshot: Promise<{ revision: string }> | undefined;

	constructor(
		@Inject(DI.config) private config: Config,
		@Inject(DI.redis) private redis: Redis.Redis,
		@Inject(DI.redisForSub) private redisForSub: Redis.Redis,
		private globalEventService: GlobalEventService,
		private loggerService: LoggerService,
	) {
		this.redisForSub.on('message', this.onMessage);
	}

	public snapshot(): Promise<{ revision: string }> {
		const fetch = () => this.redis.get(this.revisionKey).then(revision => ({ revision: revision ?? '0' }));
		if (!this.cacheEnabled) return fetch();
		const cached = this.cachedSnapshot.get();
		if (cached) return Promise.resolve(cached);
		const beforeFetch = this.latestSnapshot;
		return this.pendingSnapshot ??= fetch().then(snapshot => {
			// A publication received during the GET may already be newer.
			if (this.latestSnapshot !== beforeFetch && this.latestSnapshot &&
				BigInt(this.latestSnapshot.revision) > BigInt(snapshot.revision)) {
				return this.latestSnapshot;
			}
			this.latestSnapshot = snapshot;
			this.cachedSnapshot.set(snapshot);
			return snapshot;
		}).finally(() => {
			this.pendingSnapshot = undefined;
		});
	}

	private updateRevision(revision: string): void {
		if (this.latestSnapshot && BigInt(this.latestSnapshot.revision) > BigInt(revision)) return;
		this.latestSnapshot = { revision };
		this.cachedSnapshot.set(this.latestSnapshot);
	}

	private onMessage = (_channel: string, data: string): void => {
		if (!data.startsWith('{"channel":"broadcast",')) return;
		const { message } = JSON.parse(data) as { message?: { type: string; body?: { revision?: string } } };
		const revision = message?.body?.revision;
		if (message?.type === 'clientResourcesUpdated' && typeof revision === 'string' && /^\d+$/.test(revision)) {
			this.updateRevision(revision);
		}
	};

	public watch(): void {
		if (this.watcher) return;
		const roots = [
			{ directory: resolve(this.config.rootDir, 'packages/frontend/assets'), prefix: '/client-assets/' },
			{ directory: resolve(this.config.rootDir, 'packages/backend/assets'), prefix: '/static-assets/' },
		];
		const logger = this.loggerService.getLogger('client-resources');
		this.watcher = new FSWatcher({
			ignoreInitial: true,
			awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
		});
		this.watcher.on('all', (event, path) => {
			if (!['add', 'change', 'unlink'].includes(event)) return;
			for (const root of roots) {
				const name = relative(root.directory, resolve(path));
				if (name === '..' || name.startsWith(`..${sep}`)) continue;
				this.paths.add(root.prefix + name.split(sep).map(encodeURIComponent).join('/'));
				break;
			}
			this.schedule();
		});
		// A restart may follow an offline resource update. Both clients compare
		// this shared revision after reconnecting, without replacing their page.
		this.watcher.on('ready', () => {
			this.refreshAll = true;
			this.schedule();
		});
		this.watcher.on('error', error => logger.error(error instanceof Error ? error : String(error)));
		this.watcher.add(roots.map(root => root.directory));
	}

	private schedule(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.publish().catch(error => this.loggerService.getLogger('client-resources').error(error));
		}, 150);
		this.timer.unref();
	}

	private async publish(): Promise<void> {
		const paths = this.refreshAll ? [] : [...this.paths];
		this.paths.clear();
		this.refreshAll = false;
		const revision = String(await this.redis.incr(this.revisionKey));
		this.updateRevision(revision);
		this.globalEventService.publishBroadcastStream('clientResourcesUpdated', { revision, paths });
	}

	public async onApplicationShutdown(): Promise<void> {
		this.redisForSub.off('message', this.onMessage);
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		await this.watcher?.close();
		this.watcher = null;
	}
}
