/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { previewOrigin } from './github-preview.cjs';

const WRANGLER = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const WORKER_NAME = 'trekker-camp-preview';
const { PREVIEW_NAME, PREVIEW_URL, CLOUDFLARE_WORKERS_SUBDOMAIN } = process.env;
const PREVIEW_BINDINGS = [
	'CAMP_ASSETS_TOKEN',
	'CAMP_PREVIEW_HEARTLINK_SEED',
	'CAMP_PREVIEW_SETUP_PASSWORD',
	'PREVIEW_ADMIN_USERNAME',
	'PREVIEW_ADMIN_PASSWORD',
	'PREVIEW_ALLOW_REGISTRATION',
	'PREVIEW_SEED_TEST_USERS',
	'PREVIEW_ACCESS_TOKEN',
	'GITHUB_OAUTH_COOKIE_SECRET',
];

export function previewApps(apps, name) {
	const prefix = `${WORKER_NAME}_${name}_`;
	return apps.filter(app => app.name.startsWith(prefix));
}

function wrangler(command, args, missingCodes = []) {
	const env = { ...process.env, FORCE_COLOR: '0', WRANGLER_SEND_METRICS: 'false' };
	for (const name of PREVIEW_BINDINGS) delete env[name];
	try {
		return execFileSync(process.execPath, [WRANGLER, ...command, ...args], {
			env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
		});
	} catch (error) {
		const raw = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
		const codes = [...raw.matchAll(/\[code: (\d+)\]/g)].map(match => Number(match[1]));
		if (codes.length > 0 && codes.every(code => missingCodes.includes(code))) return null;
		let sanitized = raw;
		for (const secretName of [...PREVIEW_BINDINGS, 'CLOUDFLARE_API_TOKEN']) {
			const val = process.env[secretName];
			if (val && val.length >= 6) sanitized = sanitized.replaceAll(val, '***');
		}
		const tail = sanitized.trim().split('\n').slice(-25).join('\n');
		if (tail) console.error(tail);
		const apiError = codes.length > 0 ? `, Cloudflare API code ${codes.join(', ')}` : '';
		throw new Error(`wrangler ${command.join(' ')} failed (exit ${error.status ?? error.code}${apiError}).`);
	}
}

function deploy() {
	const bindings = Object.fromEntries(PREVIEW_BINDINGS.map(name => [name, process.env[name]]).filter(([, value]) => value));
	if (!bindings.CAMP_PREVIEW_HEARTLINK_SEED) throw new Error('CAMP_PREVIEW_HEARTLINK_SEED is required to publish a Preview.');
	const args = ['--name', PREVIEW_NAME, '--json', '--ignore-base-config', '--var', `CAMP_PREVIEW_URL:${PREVIEW_URL}`];
	const secretsDir = mkdtempSync(join(tmpdir(), 'camp-preview-'));
	try {
		const secretsFile = join(secretsDir, 'secrets.json');
		writeFileSync(secretsFile, JSON.stringify(bindings), { mode: 0o600 });
		args.push('--secrets-file', secretsFile);
		wrangler(['preview'], args);
		console.log(`Published Preview ${PREVIEW_NAME}.`);
	} finally {
		rmSync(secretsDir, { recursive: true, force: true });
	}
}

export async function smokeArtwork(origin, request, expectCampAssets = false) {
	const verifyImage = async (path, type) => {
		const response = await request(new URL(path, origin));
		const valid = response.ok && response.headers.get('content-type')?.split(';')[0] === type;
		await response.body?.cancel();
		if (!valid) throw new Error(`Preview artwork check failed for ${path} (HTTP ${response.status}, expected ${type}).`);
	};
	await verifyImage('/client-assets/trekker-camp/branding/icon-v1.svg', 'image/svg+xml');
	await verifyImage('/client-assets/trekker-camp/characters/maou/tutorial-avatar-v3.png', 'image/png');
	if (new URL(origin).hostname === 'pr58-trekker-camp-preview.hepudding.workers.dev') {
		const base = '/client-assets/camp/potentials/v1/';
		for (const lang of ['zh-CN', 'zh-TW', 'ja-JP']) {
			const catalog = await request(new URL(base + lang + '.json', origin));
			if (!catalog.ok || (await catalog.json()).length !== 1249) throw new Error('Invalid potential catalog for ' + lang);
		}
		for (const image of ['rare_vestige_card_4', 'rare_vestige_card_5', 'generic_potential_icon']) {
			await verifyImage(base + image + '.png', 'image/png');
		}
	}
	const response = await request(new URL('/api/emojis', origin));
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Preview emoji list failed (HTTP ${response.status}).`);
	}
	const { emojis } = await response.json();
	const campEmojis = emojis.filter(({ name }) => /^stella_sora_\d+$/.test(name));
	if (expectCampAssets && campEmojis.length === 0) throw new Error('Configured preview artwork did not yield any Stella Sora emoji.');
	const types = new Set();
	for (const { name, url } of campEmojis) {
		const image = new URL(url, origin);
		const path = `/client-assets/camp/emojis/stella-sora/${name}`;
		if (image.origin !== origin || (image.pathname !== `${path}.png` && image.pathname !== `${path}.gif`)) continue;
		const type = image.pathname.endsWith('.gif') ? 'image/gif' : 'image/png';
		if (types.has(type)) continue;
		await verifyImage(image.pathname, type);
		types.add(type);
	}
	if (campEmojis.length > 0 && types.size === 0) throw new Error('Preview Stella Sora emoji did not reference local artwork.');
	return types.size;
}

async function smoke() {
	const headers = { Accept: 'application/json' };
	if (process.env.PREVIEW_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.PREVIEW_ACCESS_TOKEN}`;
	const deadline = Date.now() + 8 * 60 * 1000;
	let lastStatus = 'connection pending';
	let ready = false;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${PREVIEW_URL}/_preview/health`, {
				headers, signal: AbortSignal.timeout(5_000), redirect: 'manual',
			});
			lastStatus = `HTTP ${response.status}`;
			const isJson = response.headers.get('content-type')?.includes('application/json');
			if (isJson) {
				const health = await response.json();
				if (response.ok && health.status === 'ready' && health.previewUrl === PREVIEW_URL && health.running === true) {
					ready = true;
					break;
				}
				if (['starting', 'error', 'ready'].includes(health.status)) lastStatus += ` (${health.status})`;
			} else {
				await response.body?.cancel();
			}
		} catch {
			lastStatus = 'connection or response unavailable';
		}
		await setTimeout(3_000);
	}
	if (!ready) throw new Error(`Preview did not become ready at ${PREVIEW_URL} (${lastStatus}). Check the preview route and Worker/Container logs.`);
	const count = await smokeArtwork(PREVIEW_URL, url => fetch(url, {
		headers, signal: AbortSignal.timeout(10_000), redirect: 'manual',
	}), process.env.PREVIEW_EXPECT_CAMP_ASSETS === 'true');
	console.log(`Ready: ${PREVIEW_URL} (public artwork and ${count} Stella Sora emoji image format(s) checked).`);
}

function cleanup() {
	// Wrangler reports 10025 for a missing Preview and 10007 or 10090 for a missing Worker.
	wrangler(['preview', 'delete'], ['--name', PREVIEW_NAME, '--skip-confirmation'], [10025, 10007, 10090]);
	const apps = JSON.parse(wrangler(['containers', 'list'], ['--json']));
	for (const app of previewApps(apps, PREVIEW_NAME)) {
		wrangler(['containers', 'delete'], [app.id]);
	}
	console.log(`Removed Preview ${PREVIEW_NAME} and its container applications.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	try {
		if (PREVIEW_URL !== previewOrigin(PREVIEW_NAME, CLOUDFLARE_WORKERS_SUBDOMAIN)) {
			throw new Error('PREVIEW_URL must match the canonical workers.dev Preview URL.');
		}
		switch (process.argv[2]) {
			case 'deploy': deploy(); break;
			case 'smoke': await smoke(); break;
			case 'delete': cleanup(); break;
			default: throw new Error('Expected deploy, smoke, or delete.');
		}
	} catch (error) {
		console.error(error instanceof SyntaxError ? 'Wrangler did not return valid JSON.' : error.message);
		process.exitCode = 1;
	}
}
