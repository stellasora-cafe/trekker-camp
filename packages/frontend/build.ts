import * as fs from 'fs/promises';
import url from 'node:url';
import path from 'node:path';
import { execa } from 'execa';
import locales from 'i18n';
import { parseAst } from 'rolldown/parseAst';
import { LocaleInliner } from '../frontend-builder/locale-inliner.js';
import { createLogger } from '../frontend-builder/logger.js';
import type { Manifest } from 'vite';

// requires node 21 or later
const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const outputDir = __dirname + '/../../built/_frontend_vite_';

/**
 * @return {Promise<void>}
 */
async function viteBuild() {
	await execa('vite', ['build'], {
		cwd: __dirname,
		stdout: process.stdout,
		stderr: process.stderr,
	});
}

async function updateBootAssets(inliner: LocaleInliner) {
	const manifestPath = path.join(outputDir, 'manifest.json');
	const manifest: Manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
	const dictionary = `${inliner.scriptsDir}/${inliner.i18nFileName}`;

	await Promise.all(Object.values(manifest).map(async chunk => {
		if (!chunk.imports?.some(key => manifest[key]?.file === dictionary)) return;
		const file = path.posix.relative(inliner.scriptsDir, chunk.file);
		const localizedImports = await Promise.all(Object.keys(locales).map(async lang => {
			const code = await fs.readFile(path.join(outputDir, lang, file), 'utf-8');
			return parseAst(code).body.some(statement => {
				if (statement.type !== 'ImportDeclaration' && statement.type !== 'ExportNamedDeclaration' && statement.type !== 'ExportAllDeclaration') return false;
				return statement.source != null && path.posix.join(path.posix.dirname(chunk.file), statement.source.value) === dictionary;
			});
		}));

		// The backend follows this graph for modulepreload hints. Localized builds can eliminate the dictionary import.
		if (!localizedImports.some(Boolean)) {
			chunk.imports = chunk.imports.filter(key => manifest[key]?.file !== dictionary);
		}
	}));

	// Let the inline splash paint while the loader fetches the application styles.
	const stylesheets = new Set<string>();
	const visited = new Set<string>();

	function moveStyles(key: string) {
		const chunk = manifest[key];
		if (chunk == null || visited.has(key)) return;
		visited.add(key);
		for (const file of chunk.css ?? []) stylesheets.add(file);
		delete chunk.css;
		for (const dependency of chunk.imports ?? []) moveStyles(dependency);
	}

	moveStyles('src/_boot_.ts');

	const loaderPath = path.join(outputDir, 'loader/boot.js');
	const loader = await fs.readFile(loaderPath, 'utf-8');
	const stylesheetPlaceholder = 'const appStylesheets = [];';
	const notePlaceholder = 'const noteEntry = null;';
	const noteEntry = manifest['src/pages/note.vue']?.file;
	if (!loader.includes(stylesheetPlaceholder) || !loader.includes(notePlaceholder) || !noteEntry) {
		throw new Error('Startup asset information is missing from the frontend build.');
	}
	await fs.writeFile(loaderPath, loader
		.replace(stylesheetPlaceholder, `const appStylesheets = ${JSON.stringify([...stylesheets])};`)
		.replace(notePlaceholder, `const noteEntry = ${JSON.stringify(noteEntry)};`));
	await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
}

async function buildAllLocale() {
	const logger = createLogger();
	const inliner = await LocaleInliner.create({
		outputDir,
		logger,
		scriptsDir: 'scripts',
		i18nFile: 'src/i18n.ts',
	});

	await inliner.loadFiles();

	inliner.collectsModifications();

	await inliner.saveAllLocales(locales);

	if (logger.errorCount > 0) {
		throw new Error(`Build failed with ${logger.errorCount} errors and ${logger.warningCount} warnings.`);
	}

	await updateBootAssets(inliner);
}

async function build() {
	await fs.rm(outputDir, { recursive: true, force: true });
	await viteBuild();
	await buildAllLocale();
}

await build();
