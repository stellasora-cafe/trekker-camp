/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { handleRouterRequest } from '../router/worker.js';

const oauthEnv = {
	GITHUB_OAUTH_CLIENT_ID: 'gh_client_id_test',
	GITHUB_OAUTH_CLIENT_SECRET: 'gh_client_secret_test',
	GITHUB_OAUTH_COOKIE_SECRET: '0123456789abcdef0123456789abcdef',
	PREVIEW_ACCESS_TOKEN: 'ci-smoke-token',
};

test('GitHub OAuth router blocks unauthenticated HTML/API/WS without waking upstream preview', async () => {
	let upstreamCalls = 0;
	const mockFetch = async () => {
		upstreamCalls++;
		return new Response('should not run', { status: 200 });
	};

	const htmlRes = await handleRouterRequest(new Request('https://pr52-tcweb-sscafe.pudcraft.app/notes/1', {
		headers: { accept: 'text/html' },
	}), oauthEnv, mockFetch);
	assert.equal(htmlRes.status, 302);
	assert.equal(htmlRes.headers.get('location'), 'https://auth-tcweb-sscafe.pudcraft.app/login?host=pr52-tcweb-sscafe.pudcraft.app&next=%2Fnotes%2F1');

	const apiRes = await handleRouterRequest(new Request('https://pr52-tcweb-sscafe.pudcraft.app/api/meta', {
		method: 'POST',
	}), oauthEnv, mockFetch);
	assert.equal(apiRes.status, 401);

	const wsRes = await handleRouterRequest(new Request('https://pr52-tcweb-sscafe.pudcraft.app/streaming', {
		headers: { upgrade: 'websocket' },
	}), oauthEnv, mockFetch);
	assert.equal(wsRes.status, 401);
	assert.equal(upstreamCalls, 0);
});

test('GitHub OAuth flow allows active org member, mints host-bound cookie, and strips it upstream', async () => {
	const mockFetch = async (input) => {
		const url = typeof input === 'string' ? input : input.url;
		if (url === 'https://github.com/login/oauth/access_token') {
			return Response.json({ access_token: 'gho_test_token' });
		}
		if (url === 'https://api.github.com/user') {
			return Response.json({ login: 'HePudding' });
		}
		if (url === 'https://api.github.com/user/memberships/orgs/stellasora-cafe') {
			return Response.json({ state: 'active', role: 'admin' });
		}
		if (url.startsWith('https://pr52-tcweb-sscafe-trekker-camp-preview.hepudding.workers.dev/')) {
			assert.equal(input.headers.get('cookie'), 'cs_session=keepme');
			assert.equal(input.headers.get('x-forwarded-host'), 'pr52-tcweb-sscafe.pudcraft.app');
			return new Response('ok', { status: 200 });
		}
		throw new Error(`Unexpected fetch: ${url}`);
	};

	const loginRes = await handleRouterRequest(
		new Request('https://auth-tcweb-sscafe.pudcraft.app/login?host=pr52-tcweb-sscafe.pudcraft.app&next=%2Fadmin'),
		oauthEnv,
		mockFetch,
	);
	assert.equal(loginRes.status, 302);
	const ghUrl = new URL(loginRes.headers.get('location'));
	const stateParam = ghUrl.searchParams.get('state');
	const stateCookie = loginRes.headers.get('set-cookie').split(';')[0];

	const cbRes = await handleRouterRequest(
		new Request(`https://auth-tcweb-sscafe.pudcraft.app/callback?code=abc&state=${encodeURIComponent(stateParam)}`, {
			headers: { cookie: stateCookie },
		}),
		oauthEnv,
		mockFetch,
	);
	assert.equal(cbRes.status, 302);
	const completeUrl = cbRes.headers.get('location');
	assert.ok(completeUrl.startsWith('https://pr52-tcweb-sscafe.pudcraft.app/_preview/oauth-complete?ticket='));

	const completeRes = await handleRouterRequest(new Request(completeUrl), oauthEnv, mockFetch);
	assert.equal(completeRes.status, 303);
	assert.equal(completeRes.headers.get('location'), '/admin');
	const authCookie = completeRes.headers.get('set-cookie').split(';')[0];

	const proxied = await handleRouterRequest(new Request('https://pr52-tcweb-sscafe.pudcraft.app/api/meta', {
		headers: { cookie: `${authCookie}; cs_session=keepme` },
	}), oauthEnv, mockFetch);
	assert.equal(proxied.status, 200);
});

test('GitHub OAuth rejects non-member non-maintainer with 403', async () => {
	const mockFetch = async (input) => {
		const url = typeof input === 'string' ? input : input.url;
		if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_outsider' });
		if (url === 'https://api.github.com/user') return Response.json({ login: 'stranger' });
		if (url === 'https://api.github.com/user/memberships/orgs/stellasora-cafe') return new Response(null, { status: 404 });
		if (url === 'https://api.github.com/repos/stellasora-cafe/trekker-camp') return Response.json({ permissions: { pull: true, push: false, maintain: false, admin: false } });
		throw new Error(`Unexpected fetch: ${url}`);
	};

	const loginRes = await handleRouterRequest(
		new Request('https://auth-tcweb-sscafe.pudcraft.app/login?host=pr52-tcweb-sscafe.pudcraft.app&next=%2F'),
		oauthEnv,
		mockFetch,
	);
	const stateParam = new URL(loginRes.headers.get('location')).searchParams.get('state');
	const stateCookie = loginRes.headers.get('set-cookie').split(';')[0];

	const cbRes = await handleRouterRequest(
		new Request(`https://auth-tcweb-sscafe.pudcraft.app/callback?code=abc&state=${encodeURIComponent(stateParam)}`, {
			headers: { cookie: stateCookie },
		}),
		oauthEnv,
		mockFetch,
	);
	assert.equal(cbRes.status, 403);
});
