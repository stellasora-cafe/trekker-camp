/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { bootstrap, createReadinessServer } from '../preview-admin.mjs';

test('preview seeding resumes without reassigning roles or changing existing accounts', async t => {
	const users = new Map([['admin2', 'existing-user']]);
	const admins = new Set();
	let logins = 0;
	let readyCount = 0;
	let roleCreated = false;
	const settings = {
		CAMP_PREVIEW_URL: 'http://127.0.0.1:3000',
		PREVIEW_ADMIN_USERNAME: 'root',
		PREVIEW_ADMIN_PASSWORD: 'preview-test-only',
		PREVIEW_EXISTING_ROOT_ID: 'root',
		PREVIEW_ALLOW_REGISTRATION: 'false',
		PREVIEW_SEED_TEST_USERS: 'true',
	};
	const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
	Object.assign(process.env, settings);
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value == null) delete process.env[key];
			else process.env[key] = value;
		}
	});
	t.mock.method(globalThis, 'fetch', async (url, init) => {
		const { pathname } = new URL(url);
		if (pathname === '/healthz') return new Response(null);
		const body = JSON.parse(init.body);
		switch (pathname) {
			case '/api/signin-flow':
				logins++;
				return Response.json({ finished: true, id: 'root', i: 'cs_preview' });
			case '/api/admin/update-meta': return new Response(null, { status: 204 });
			case '/api/meta': return Response.json({ name: '旅人营地 Preview', disableRegistration: true });
			case '/api/admin/roles/list':
				return Response.json([
					{ id: 'unrelated', name: 'Other', isAdministrator: true },
					...(roleCreated ? [{ id: 'preview', name: 'Preview Admin', isAdministrator: true }] : []),
				]);
			case '/api/admin/roles/create':
				assert.equal(roleCreated, false);
				roleCreated = true;
				return Response.json({ id: 'preview' });
			case '/api/users/show':
				return users.has(body.username)
					? Response.json({ id: users.get(body.username) })
					: Response.json({ error: { code: 'NO_SUCH_USER' } }, { status: 400 });
			case '/api/admin/accounts/create':
				assert.equal(users.has(body.username), false);
				users.set(body.username, body.username);
				return Response.json({ id: body.username });
			case '/api/admin/roles/assign':
				assert.equal(body.roleId, 'preview');
				assert.equal(admins.has(body.userId), false);
				admins.add(body.userId);
				return new Response(null, { status: 204 });
			default: throw new Error('Unexpected preview request ' + pathname);
		}
	});

	await bootstrap(() => {
		assert.equal(users.size, 10);
		readyCount++;
	});
	assert.equal(users.size, 150);
	assert.equal(admins.size, 49);
	assert.equal(admins.has('existing-user'), false);
	assert.equal(admins.has('test1'), false);
	assert.equal(admins.has('admin50'), true);
	users.delete('test100');
	await bootstrap(() => { readyCount++; });
	assert.equal(users.size, 150);
	assert.equal(users.has('test100'), true);
	assert.equal(admins.size, 49);
	assert.equal(readyCount, 2);
	assert.equal(logins, 2);
});

test('the preview readiness port serves only GET /ready and waits for bootstrap', async t => {
	const { server, markReady } = createReadinessServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => server.close());
	const url = 'http://127.0.0.1:' + server.address().port + '/ready';
	const starting = await fetch(url);
	assert.equal(starting.status, 503);
	assert.equal(await starting.text(), 'starting');
	markReady();
	const ready = await fetch(url);
	assert.equal(ready.status, 200);
	assert.equal(ready.headers.get('cache-control'), 'no-store');
	assert.equal(await ready.text(), 'ready');
	assert.equal((await fetch(url + '/extra')).status, 404);
	assert.equal((await fetch(url, { method: 'POST' })).status, 404);
});
