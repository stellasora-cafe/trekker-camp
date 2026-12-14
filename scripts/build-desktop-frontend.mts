/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, loadConfigFromFile } from '../packages/frontend/node_modules/vite/dist/node/index.js';
import { LocaleInliner } from '../packages/frontend-builder/locale-inliner.js';
import { createLogger } from '../packages/frontend-builder/logger.js';
import locales from '../packages/i18n/built/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const frontend = path.join(root, 'packages/frontend');
const output = path.join(root, 'built/desktop-frontend-staging');
const viteOutput = path.join(output, 'vite');
const meta = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

// This output is generated inside the server build directory.
if (!output.startsWith(path.join(root, 'built') + path.sep)) throw new Error('Invalid frontend output path');
await fs.rm(output, { recursive: true, force: true });
await fs.mkdir(output, { recursive: true });

// Desktop includes local syntax grammars and produces a different bundle graph.
// Preserve the web build's diagnostics when both builds run in the same job.
for (const variable of ['FRONTEND_BUNDLE_VISUALIZER_FILE', 'FRONTEND_BUNDLE_VISUALIZER_HTML_FILE']) {
	const filename = process.env[variable];
	if (filename) process.env[variable] = path.join(path.dirname(filename), `desktop-${path.basename(filename)}`);
}

const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(frontend, 'vite.config.ts'), frontend);
if (!loaded) throw new Error('Frontend Vite configuration not found');
const config = loaded.config;
const rolldown = config.build!.rolldownOptions!;
const configuredOutput = rolldown.output;
if (Array.isArray(configuredOutput)) throw new Error('Expected one frontend output');

await build({
	...config,
	configFile: false,
	root: frontend,
	mode: 'production',
	build: {
		...config.build,
		outDir: viteOutput,
		emptyOutDir: true,
		rolldownOptions: {
			...rolldown,
			// Syntax highlighting definitions must work without the CDN too.
			external: [],
			output: { ...configuredOutput, paths: undefined },
		},
	},
});

const logger = createLogger();
const inliner = await LocaleInliner.create({ outputDir: viteOutput, logger, scriptsDir: 'scripts', i18nFile: 'src/i18n.ts' });
await inliner.loadFiles();
inliner.collectsModifications();
await inliner.saveAllLocales(locales);
if (logger.errorCount > 0) throw new Error('Desktop localization failed');

async function copyPublic(source: string, destination: string) {
	await fs.mkdir(destination, { recursive: true });
	for (const item of await fs.readdir(source, { withFileTypes: true })) {
		// The camp junction is privately licensed runtime artwork and fonts.
		if (item.name === 'camp' || item.isSymbolicLink()) continue;
		const from = path.join(source, item.name);
		const to = path.join(destination, item.name);
		if (item.isDirectory()) await copyPublic(from, to);
		else if (item.isFile()) await fs.copyFile(from, to);
	}
}

await copyPublic(path.join(frontend, 'assets'), path.join(output, 'client-assets'));
await copyPublic(path.join(root, 'packages/backend/assets'), path.join(output, 'static-assets'));
await fs.copyFile(path.join(output, 'client-assets/trekker-camp/branding/favicon-v1.ico'), path.join(output, 'favicon.ico'));
await fs.copyFile(path.join(output, 'client-assets/trekker-camp/branding/apple-touch-icon-v1.png'), path.join(output, 'apple-touch-icon.png'));
await fs.mkdir(path.join(output, 'assets/locales'), { recursive: true });
for (const [lang, locale] of Object.entries(locales)) {
	await fs.writeFile(path.join(output, `assets/locales/${lang}.${meta.version}.json`), JSON.stringify({ ...locale, _version_: meta.version }));
}

const manifest = JSON.parse(await fs.readFile(path.join(viteOutput, 'manifest.json'), 'utf8'));
const styles = new Set<string>();
const visited = new Set<string>();
function collectStyles(key: string) {
	if (visited.has(key)) return;
	visited.add(key);
	const chunk = manifest[key];
	if (!chunk) throw new Error(`Missing manifest chunk: ${key}`);
	for (const css of chunk.css ?? []) styles.add(css);
	for (const imported of chunk.imports ?? []) collectStyles(imported);
}
collectStyles('src/_boot_.ts');
const entry = manifest['src/_boot_.ts'].file;
const langs = Object.keys(locales);
// Host API 2 through desktop 0.1.4 accepts only zh-CN and zh-TW in bundle.json.
// The packaged loader selects from all localized entries, including Japanese.
const loaderPath = path.join(viteOutput, 'loader/boot.js');
const loader = await fs.readFile(loaderPath, 'utf8');
const langPlaceholder = 'const supportedLangs = LANGS;';
if (!loader.includes(langPlaceholder)) throw new Error('Desktop bootloader language placeholder is missing');
for (const lang of langs) {
	await fs.access(path.join(viteOutput, entry.replace(/^scripts\//, `${lang}/`)));
}
await fs.writeFile(loaderPath, loader.replace(langPlaceholder, `const supportedLangs = ${JSON.stringify(langs)};`));

await fs.writeFile(path.join(output, 'bundle.json'), JSON.stringify({
	version: meta.version,
	entry,
	css: [...styles],
	langs: ['zh-CN', 'zh-TW'],
}, null, 2));
