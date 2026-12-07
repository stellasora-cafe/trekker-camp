/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, it, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import type { Manifest } from 'vite';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/Meta.js';
import type { MetaEntityService } from '@/core/entities/MetaEntityService.js';
import { HtmlTemplateService } from '@/server/web/HtmlTemplateService.js';

describe('HtmlTemplateService', () => {
	it('collects recursive static entry imports into modulePreloads', () => {
		const service = new HtmlTemplateService(
			{ rootDir: process.cwd(), version: 'test', url: 'https://example.test' } as Config,
			{ name: 'Camp', federation: 'none' } as MiMeta,
			mockDeep<MetaEntityService>(),
		);

		const manifest: Manifest = {
			'src/_boot_.ts': {
				file: 'scripts/entry.js',
				isEntry: true,
				css: ['assets/entry.css'],
				imports: ['_vue.js'],
			},
			'_vue.js': {
				file: 'scripts/vue.js',
				css: ['assets/vue.css'],
				imports: ['_shared.js'],
			},
			'_shared.js': {
				file: 'scripts/shared.js',
				css: ['assets/shared.css'],
			},
		};

		const collected = (service as unknown as { collectViteAssetFiles(m: Manifest): { entryJs: string | null; css: string[]; modulePreloads: string[] } }).collectViteAssetFiles(manifest);
		expect(collected.entryJs).toBe('scripts/entry.js');
		expect(collected.css).toEqual(['assets/entry.css', 'assets/vue.css', 'assets/shared.css']);
		expect(collected.modulePreloads).toEqual(['scripts/vue.js', 'scripts/shared.js']);
	});

	it('caches and deduplicates packed metaJson across concurrent HTML renders', async () => {
		const metaEntityService = mockDeep<MetaEntityService>();
		metaEntityService.packDetailed.mockResolvedValue({ name: 'Camp' } as Awaited<ReturnType<MetaEntityService['packDetailed']>>);

		const meta = { name: 'Camp', federation: 'none', policies: {} } as MiMeta;
		const service = new HtmlTemplateService(
			{
				rootDir: process.cwd(),
				version: 'test',
				url: 'https://example.test',
				frontendManifestExists: false,
				frontendEmbedManifestExists: false,
			} as Config,
			meta,
			metaEntityService,
		);

		const [first, second] = await Promise.all([
			service.getCommonData(),
			service.getCommonData(),
		]);
		const third = await service.getCommonData();

		expect(first.metaJson).toBe('{"name":"Camp"}');
		expect(second.metaJson).toBe(first.metaJson);
		expect(third.metaJson).toBe(first.metaJson);
		expect(metaEntityService.packDetailed).toHaveBeenCalledTimes(1);

		meta.policies = { ltlAvailable: false };
		expect(service.getFreshMetaJson()).toBeUndefined();
		await service.getCommonData();
		expect(metaEntityService.packDetailed).toHaveBeenCalledTimes(2);
	});
});
