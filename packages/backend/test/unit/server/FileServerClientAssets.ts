/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Config } from '@/config.js';
import type { DownloadService } from '@/core/DownloadService.js';
import { FileInfoService } from '@/core/FileInfoService.js';
import { ImageProcessingService } from '@/core/ImageProcessingService.js';
import type { InternalStorageService } from '@/core/InternalStorageService.js';
import { LoggerService } from '@/core/LoggerService.js';
import type { SensitiveMediaDetectionService } from '@/core/SensitiveMediaDetectionService.js';
import type { DriveFilesRepository } from '@/models/_.js';
import { FileServerFileResolver } from '@/server/file/FileServerFileResolver.js';
import { FileServerProxyHandler } from '@/server/file/FileServerProxyHandler.js';

const dummyPath = path.resolve('test/resources/dummy-for-file-server-service.png');

describe('FileServerProxyHandler client-assets', () => {
	let tempRoot = '';
	let externalCampDir = '';
	let outsideFile = '';
	let downloadUrl: ReturnType<typeof vi.fn>;
	let fastify: FastifyInstance;

	beforeAll(async () => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-client-assets-'));
		const appRoot = path.join(tempRoot, 'app');
		const assetsRoot = path.join(appRoot, 'packages/frontend/assets');
		const publicAssetDir = path.join(assetsRoot, 'trekker-camp/branding');
		externalCampDir = path.join(tempRoot, 'private-public');
		const campEmojiDir = path.join(externalCampDir, 'emojis/stella-sora');
		outsideFile = path.join(tempRoot, 'secret.png');

		fs.mkdirSync(publicAssetDir, { recursive: true });
		fs.mkdirSync(campEmojiDir, { recursive: true });
		fs.copyFileSync(dummyPath, path.join(publicAssetDir, 'icon.png'));
		fs.copyFileSync(dummyPath, path.join(campEmojiDir, 'stella_sora_1.png'));
		fs.copyFileSync(dummyPath, outsideFile);
		fs.symlinkSync(
			externalCampDir,
			path.join(assetsRoot, 'camp'),
			process.platform === 'win32' ? 'junction' : 'dir',
		);

		const loggerService = new LoggerService();
		const sensitiveMediaDetectionService = {
			detectSensitive: async () => null,
			detectSensitiveMany: async (sources: Buffer[]) => sources.map(() => null),
		} as unknown as SensitiveMediaDetectionService;
		const fileInfoService = new FileInfoService(sensitiveMediaDetectionService, loggerService);
		const imageProcessingService = new ImageProcessingService();
		downloadUrl = vi.fn(async () => {
			throw new Error('downloadUrl should not be called for local client-assets');
		});
		const fileResolver = new FileServerFileResolver(
			{} as unknown as DriveFilesRepository,
			fileInfoService,
			{ downloadUrl } as unknown as DownloadService,
			{} as unknown as InternalStorageService,
		);
		const config = {
			url: 'https://pr52-trekker-camp-preview.hepudding.workers.dev',
			rootDir: appRoot,
			mediaProxy: 'https://pr52-trekker-camp-preview.hepudding.workers.dev/proxy',
			externalMediaProxyEnabled: false,
		} as unknown as Config;

		const proxyHandler = new FileServerProxyHandler(
			config,
			fileResolver,
			path.resolve('src/server/assets'),
			imageProcessingService,
		);

		fastify = Fastify();
		await fastify.register(fastifyStatic, {
			root: path.resolve('src/server/assets'),
			serve: false,
		});
		fastify.get<{ Params: { url: string }; Querystring: Record<string, string> }>('/proxy/:url*', async (request, reply) => {
			return await proxyHandler.handle(request, reply);
		});
		await fastify.ready();
	});

	afterAll(async () => {
		await fastify.close();
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	test('resolves own public client-assets directly from disk without HTTP loopback', async () => {
		const target = 'https://pr52-trekker-camp-preview.hepudding.workers.dev/client-assets/trekker-camp/branding/icon.png';
		const res = await fastify.inject({
			method: 'GET',
			url: `/proxy/emoji.webp?url=${encodeURIComponent(target)}&emoji=1`,
			headers: { 'user-agent': 'Mozilla/5.0' },
		});

		expect(res.statusCode).toBe(200);
		expect(res.headers['content-type']).toBe('image/webp');
		expect(downloadUrl).not.toHaveBeenCalled();
	});

	test('resolves symlinked runtime /client-assets/camp/ emojis directly from disk', async () => {
		const target = 'https://pr52-trekker-camp-preview.hepudding.workers.dev/client-assets/camp/emojis/stella-sora/stella_sora_1.png';
		const res = await fastify.inject({
			method: 'GET',
			url: `/proxy/emoji.webp?url=${encodeURIComponent(target)}&emoji=1`,
			headers: { 'user-agent': 'Mozilla/5.0' },
		});

		expect(res.statusCode).toBe(200);
		expect(res.headers['content-type']).toBe('image/webp');
		expect(downloadUrl).not.toHaveBeenCalled();
	});

	test('rejects path traversal out of client-assets', async () => {
		const target = 'https://pr52-trekker-camp-preview.hepudding.workers.dev/client-assets/camp/%2e%2e/secret.png';
		const res = await fastify.inject({
			method: 'GET',
			url: `/proxy/emoji.webp?url=${encodeURIComponent(target)}&emoji=1`,
			headers: { 'user-agent': 'Mozilla/5.0' },
		});

		expect(res.statusCode).toBe(404);
		expect(downloadUrl).not.toHaveBeenCalled();
	});

	test('rejects symlink inside camp/ that escapes the runtime public directory', async () => {
		const escapeLink = path.join(externalCampDir, 'escape.png');
		try {
			fs.symlinkSync(outsideFile, escapeLink, 'file');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
			throw error;
		}
		const target = 'https://pr52-trekker-camp-preview.hepudding.workers.dev/client-assets/camp/escape.png';
		const res = await fastify.inject({
			method: 'GET',
			url: `/proxy/emoji.webp?url=${encodeURIComponent(target)}&emoji=1`,
			headers: { 'user-agent': 'Mozilla/5.0' },
		});

		expect(res.statusCode).toBe(404);
		expect(downloadUrl).not.toHaveBeenCalled();
	});
});
