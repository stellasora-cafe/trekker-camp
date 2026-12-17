/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DurableObject } from 'cloudflare:workers';
import {
	containerRequest,
	healthResponse,
	isHtmlNavigation,
	robotsResponse,
	unavailableResponse,
	withPreviewAccess,
	type PreviewAccessEnv,
	type PreviewHealth,
} from './preview-utils.ts';

const PORT = 3000;
const READY_PORT = 3001;
const IDLE_TIMEOUT = 15 * 60 * 1000;
const BOOT_TIMEOUT = 150_000;
const API_GRACE = 5_000;
const RETRY_DELAY = 3_000;

type PreviewEnv = Env & PreviewAccessEnv & {
	CAMP_ASSETS_TOKEN?: string;
	CAMP_PREVIEW_HEARTLINK_SEED?: string;
	CAMP_PREVIEW_SETUP_PASSWORD?: string;
	PREVIEW_ADMIN_USERNAME?: string;
	PREVIEW_ADMIN_PASSWORD?: string;
	PREVIEW_ALLOW_REGISTRATION?: string;
	PREVIEW_SEED_TEST_USERS?: string;
};

const CONTAINER_ENV = [
	'CAMP_ASSETS_TOKEN',
	'CAMP_PREVIEW_HEARTLINK_SEED',
	'CAMP_PREVIEW_SETUP_PASSWORD',
	'PREVIEW_ADMIN_USERNAME',
	'PREVIEW_ADMIN_PASSWORD',
	'PREVIEW_ALLOW_REGISTRATION',
	'PREVIEW_SEED_TEST_USERS',
] as const;

export class CampPreviewContainer extends DurableObject<PreviewEnv> {
	private starting?: Promise<void>;
	private monitoring?: Promise<void>;
	private ready = false;
	private lastError: string | null = null;
	private retryAt = 0;

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const previewUrl = this.env.CAMP_PREVIEW_URL || url.origin;
		const container = this.ctx.container;
		if (!container) {
			const health: PreviewHealth = {
				status: 'error', previewUrl, running: false, lastError: '容器绑定缺失。',
			};
			return url.pathname === '/_preview/health'
				? healthResponse(health)
				: unavailableResponse(request, health);
		}

		if (!container.running) this.ready = false;
		if (!this.ready && !this.starting && Date.now() >= this.retryAt) {
			this.lastError = null;
			this.starting = this.startAndProbe(container, previewUrl)
				.catch((error: unknown) => this.recordError('容器启动失败。', error))
				.finally(() => { this.starting = undefined; });
			this.ctx.waitUntil(this.starting);
		}

		if (url.pathname === '/_preview/health') return healthResponse(this.health(container, previewUrl));
		if (this.starting && !isHtmlNavigation(request)) {
			await Promise.race([this.starting, scheduler.wait(API_GRACE)]);
		}
		if (!this.ready || !container.running) {
			return unavailableResponse(request, this.health(container, previewUrl));
		}

		try {
			const response = await container.getTcpPort(PORT).fetch(containerRequest(request, previewUrl));
			return robotsResponse(response);
		} catch (error) {
			this.recordError('容器连接暂时不可用。', error);
			return unavailableResponse(request, this.health(container, previewUrl));
		}
	}

	private health(container: Container, previewUrl: string): PreviewHealth {
		const running = container.running;
		return {
			status: this.lastError ? 'error' : this.ready && running ? 'ready' : 'starting',
			previewUrl,
			running,
			lastError: this.lastError,
		};
	}

	private async startAndProbe(container: Container, previewUrl: string): Promise<void> {
		if (!container.running) {
			const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(previewUrl).hostname);
			if (!isLoopback && !this.env.CAMP_PREVIEW_HEARTLINK_SEED) {
				throw new Error('The named Preview requires CAMP_PREVIEW_HEARTLINK_SEED.');
			}
			const env: Record<string, string> = { CAMP_PREVIEW_URL: previewUrl };
			for (const name of CONTAINER_ENV) {
				const value = this.env[name];
				if (value) env[name] = value;
			}
			container.start({ env, enableInternet: true });
		}
		this.monitor(container);
		await container.setInactivityTimeout(IDLE_TIMEOUT);

		const port = container.getTcpPort(READY_PORT);
		const deadline = Date.now() + BOOT_TIMEOUT;
		while (container.running && Date.now() < deadline) {
			const response = await port.fetch('http://container/ready', {
				signal: AbortSignal.timeout(1_000),
			}).catch(() => undefined);
			await response?.body?.cancel();
			if (response?.status === 200 && container.running) {
				this.ready = true;
				return;
			}
			await scheduler.wait(1_000);
		}
		throw new Error('Preview bootstrap did not become ready on port 3001');
	}

	private monitor(container: Container): void {
		if (this.monitoring) return;
		this.monitoring = container.monitor()
			.then(() => { this.ready = false; })
			.catch((error: unknown) => this.recordError('容器已异常停止。', error))
			.finally(() => { this.monitoring = undefined; });
		this.ctx.waitUntil(this.monitoring);
	}

	private recordError(message: string, error: unknown): void {
		this.ready = false;
		this.lastError = message;
		this.retryAt = Date.now() + RETRY_DELAY;
		console.error(message, error);
	}
}

export default {
	fetch(request, env, ctx) {
		return withPreviewAccess(request, env, authorized => {
			const namespace = ctx.exports.CampPreviewContainer;
			// An already running container keeps the artwork it fetched at boot.
			const name = env.CAMP_PREVIEW_URL === 'https://pr58-trekker-camp-preview.hepudding.workers.dev'
				? 'camp-preview-art-e9aca776'
				: 'camp-preview';
			return namespace.getByName(name).fetch(authorized);
		});
	},
} satisfies ExportedHandler<PreviewEnv>;
