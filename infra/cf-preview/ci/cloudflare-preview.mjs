/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const WRANGLER = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const WORKER_NAME = 'trekker-camp-preview';
const { PREVIEW_NAME, PREVIEW_URL, GITHUB_OUTPUT } = process.env;
const PREVIEW_BINDINGS = [
	'CAMP_PREVIEW_HEARTLINK_SEED',
	'CAMP_PREVIEW_SETUP_PASSWORD',
	'PREVIEW_ADMIN_USERNAME',
	'PREVIEW_ADMIN_PASSWORD',
	'PREVIEW_ALLOW_REGISTRATION',
	'PREVIEW_SEED_TEST_USERS',
	'PREVIEW_ACCESS_TOKEN',
];

export function workersDevUrl(result) {
	for (const value of [...(result.preview?.urls ?? []), ...(result.deployment?.urls ?? [])]) {
		const url = URL.parse(value);
		if (url?.protocol === 'https:' && url.hostname.endsWith('.workers.dev')
			&& url.href === `${url.origin}/`) return url.origin;
	}
	return undefined;
}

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

export function parseWranglerJson(output) {
	const trimmed = String(output ?? '').trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		// Wrangler with containers may print Docker build/push progress lines before the final JSON payload.
		const start = trimmed.lastIndexOf('\n{');
		if (start >= 0) return JSON.parse(trimmed.slice(start + 1));
		const firstBrace = trimmed.indexOf('{');
		const lastBrace = trimmed.lastIndexOf('}');
		if (firstBrace >= 0 && lastBrace > firstBrace) return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
		throw new SyntaxError('Wrangler did not return valid JSON.');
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
		const result = parseWranglerJson(wrangler(['preview'], args));
		const fallback = workersDevUrl(result);
		if (fallback && GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `workers_dev_url=${fallback}\n`);
		console.log(`Published Preview ${PREVIEW_NAME}.`);
	} finally {
		rmSync(secretsDir, { recursive: true, force: true });
	}
}

async function smoke() {
	const clientId = process.env.CF_ACCESS_CLIENT_ID;
	const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
	if (Boolean(clientId) !== Boolean(clientSecret)) throw new Error('Configure both Cloudflare Access service token secrets.');
	const headers = {
		Accept: 'application/json',
		...(clientId ? { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret } : {}),
	};
	if (process.env.PREVIEW_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.PREVIEW_ACCESS_TOKEN}`;
	const fallbackUrl = process.env.WORKERS_DEV_URL;
	let probeBase = PREVIEW_URL;
	const deadline = Date.now() + 8 * 60 * 1000;
	let lastStatus = 'connection pending';
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${probeBase}/_preview/health`, {
				headers, signal: AbortSignal.timeout(5_000), redirect: 'manual',
			});
			lastStatus = `HTTP ${response.status}`;
			const isJson = response.headers.get('content-type')?.includes('application/json');
			if (isJson) {
				const health = await response.json();
				if (response.ok && health.status === 'ready' && health.previewUrl === PREVIEW_URL && health.running === true) {
					console.log(`Ready: ${PREVIEW_URL}`);
					return;
				}
				if (['starting', 'error', 'ready'].includes(health.status)) lastStatus += ` (${health.status})`;
			} else {
				await response.body?.cancel();
				// Zone Bot Fight Mode may challenge datacenter runner IPs with an HTML 403; fall back to workers.dev probe.
				if (response.status === 403 && probeBase === PREVIEW_URL && fallbackUrl) {
					console.log(`Switching CI health probe to ${fallbackUrl} after zone HTTP 403 challenge.`);
					probeBase = fallbackUrl;
					continue;
				}
			}
		} catch {
			lastStatus = 'connection or response unavailable';
		}
		await setTimeout(3_000);
	}
	throw new Error(`Preview did not become ready at ${PREVIEW_URL} (${lastStatus}). Check the preview route and Worker/Container logs.`);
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
		if (!/^pr[1-9]\d*-tcweb-sscafe$/.test(PREVIEW_NAME) || PREVIEW_URL !== `https://${PREVIEW_NAME}.pudcraft.app`) {
			throw new Error('Invalid preview name or URL.');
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
