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

const ADMIN_COUNT = 50;
const TEST_COUNT = 100;
const INITIAL_SYNC_COUNT = 5;
const SEED_CONCURRENCY = 4;

async function ensureAdminRoleId(token) {
	const roles = await requireApi('admin/roles/list', { i: token });
	const existing = Array.isArray(roles) ? roles.find(role => role?.isAdministrator === true) : null;
	if (existing?.id) return existing.id;
	const created = await requireApi('admin/roles/create', {
		i: token,
		name: 'Preview Admin',
		description: 'Pre-seeded preview administrators',
		color: '#ff6b6b',
		iconUrl: null,
		target: 'manual',
		condFormula: {},
		isPublic: false,
		isModerator: false,
		isAdministrator: true,
		isExplorable: false,
		asBadge: false,
		canEditMembersByModerator: false,
		displayOrder: 0,
		policies: {},
	});
	return created.id;
}

async function ensureAccount(token, username, password, adminRoleId = null) {
	const { response, data } = await api('users/show', { username });
	let userId = response.ok ? data?.id : null;
	if (!userId) {
		if (data?.error?.code !== 'NO_SUCH_USER') {
			throw new Error(`Preview user lookup failed for ${username} (HTTP ${response.status}).`);
		}
		const created = await requireApi('admin/accounts/create', { i: token, username, password });
		userId = created?.id;
	}
	if (adminRoleId && userId) {
		await requireApi('admin/roles/assign', { i: token, roleId: adminRoleId, userId, expiresAt: null });
	}
}

async function runPool(items, concurrency, fn) {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const item = items[cursor++];
			await fn(item);
		}
	});
	await Promise.all(workers);
}

function seedTargets(range) {
	const list = [];
	const adminStart = range === 'initial' ? 1 : INITIAL_SYNC_COUNT + 1;
	const adminEnd = range === 'initial' ? Math.min(INITIAL_SYNC_COUNT, ADMIN_COUNT) : ADMIN_COUNT;
	for (let i = adminStart; i <= adminEnd; i++) list.push({ username: `admin${i}`, isAdmin: true });
	const testStart = range === 'initial' ? 1 : INITIAL_SYNC_COUNT + 1;
	const testEnd = range === 'initial' ? Math.min(INITIAL_SYNC_COUNT, TEST_COUNT) : TEST_COUNT;
	for (let i = testStart; i <= testEnd; i++) list.push({ username: `test${i}`, isAdmin: false });
	return list;
}

async function seedAccounts(token, password, range) {
	if (env.PREVIEW_SEED_TEST_USERS === 'false') return;
	const targets = seedTargets(range);
	if (targets.length === 0) return;
	const adminRoleId = targets.some(t => t.isAdmin) ? await ensureAdminRoleId(token) : null;
	await runPool(targets, SEED_CONCURRENCY, item => ensureAccount(token, item.username, password, item.isAdmin ? adminRoleId : null));
}

async function bootstrap() {
	const username = env.PREVIEW_ADMIN_USERNAME || 'camp_preview_admin';
	const password = adminPassword();
	if (process.argv.includes('--seed-rest')) {
		if (env.PREVIEW_SEED_TEST_USERS === 'false') return;
		const account = await requireApi('signin-flow', { username, password });
		if (account?.finished !== true || typeof account.i !== 'string') {
			throw new Error('Preview background seeding could not sign in as root admin.');
		}
		await seedAccounts(account.i, password, 'rest');
		return;
	}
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
	await seedAccounts(token, password, 'initial');
	const meta = await requireApi('meta', { detail: true });
	if (meta?.disableRegistration !== disableRegistration || meta.name !== name) {
		throw new Error('Preview registration policy or name was not applied.');
	}
}

await bootstrap();
