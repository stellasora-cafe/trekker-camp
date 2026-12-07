/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { vaultPorts } from './preview-heartlink-keys.mjs';

const env = process.env;
const base = 'http://127.0.0.1:3000';
const headers = { 'Content-Type': 'application/json', 'X-Camp-Client': 'web-v1' };

async function waitForServices() {
	const urls = [`${base}/healthz`, ...Object.values(vaultPorts).map(port => `http://127.0.0.1:${port}/healthz`)];
	for (let attempt = 0; attempt < 120; attempt++) {
		const checks = await Promise.all(urls.map(async url => {
			try {
				const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: 'error' });
				await response.body?.cancel();
				return response.ok;
			} catch {
				return false;
			}
		}));
		if (checks.every(Boolean)) return;
		await setTimeout(1000);
	}
	throw new Error('Misskey and the Heartlink vault nodes did not become healthy.');
}

function adminPassword() {
	if (env.PREVIEW_ADMIN_PASSWORD) return env.PREVIEW_ADMIN_PASSWORD;
	const path = '/var/lib/camp-preview/bootstrap/admin-password';
	try {
		writeFileSync(path, randomBytes(24).toString('hex'), { mode: 0o600, flag: 'wx' });
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
	}
	return readFileSync(path, 'utf8');
}

async function api(endpoint, params) {
	const response = await fetch(`${base}/api/${endpoint}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(params),
		signal: AbortSignal.timeout(15_000),
		redirect: 'error',
	});
	const data = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : null;
	return { response, data };
}

async function requireApi(endpoint, params) {
	const { response, data } = await api(endpoint, params);
	if (!response.ok) throw new Error(`Preview bootstrap ${endpoint} failed (HTTP ${response.status}).`);
	return data;
}

async function bootstrap() {
	const username = env.PREVIEW_ADMIN_USERNAME || 'camp_preview_admin';
	const password = adminPassword();
	await waitForServices();
	let token;
	if (env.PREVIEW_EXISTING_ROOT_ID) {
		const account = await requireApi('signin-flow', { username, password });
		if (account?.finished !== true || account.id !== env.PREVIEW_EXISTING_ROOT_ID) {
			throw new Error('Preview credentials do not identify the existing root administrator.');
		}
		token = account.i;
	} else {
		const account = await requireApi('admin/accounts/create', { username, password, setupPassword: env.CAMP_PREVIEW_SETUP_PASSWORD });
		token = account?.token;
	}
	if (typeof token !== 'string' || !token.startsWith('cs_')) throw new Error('Preview admin session was not issued.');

	const pr = /^pr([1-9]\d*)-trekker-camp-preview\.[a-z0-9-]+\.workers\.dev$/.exec(new URL(env.CAMP_PREVIEW_URL).hostname)?.[1];
	const name = pr ? `旅人营地 Preview (PR #${pr})` : '旅人营地 Preview';
	const disableRegistration = env.PREVIEW_ALLOW_REGISTRATION !== 'true';
	await requireApi('admin/update-meta', { i: token, name, disableRegistration });
	if (env.PREVIEW_SEED_TEST_USERS === 'true') {
		for (const username of ['preview_alice', 'preview_bob']) {
			const { response, data } = await api('users/show', { username });
			if (response.ok) continue;
			if (data?.error?.code !== 'NO_SUCH_USER') throw new Error(`Preview user lookup failed (HTTP ${response.status}).`);
			await requireApi('admin/accounts/create', { i: token, username, password });
		}
	}
	const meta = await requireApi('meta', { detail: true });
	if (meta?.disableRegistration !== disableRegistration || meta.name !== name) {
		throw new Error('Preview registration policy or name was not applied.');
	}
}

await bootstrap();
