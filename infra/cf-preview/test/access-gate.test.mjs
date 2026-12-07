/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const hook = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true };
		return next(specifier, context);
	},
});
const { default: worker } = await import('../src/index.ts');
hook.deregister();

const parent = 'https://trekker-camp-preview.hepudding.workers.dev';
const origin = 'https://pr52-trekker-camp-preview.hepudding.workers.dev';
const otherOrigin = 'https://pr53-trekker-camp-preview.hepudding.workers.dev';
const previewHost = new URL(origin).hostname;
const secret = 'local-edge-test-token';
const cookieName = '__Host-camp_preview_gate';
const stateCookieName = '__Host-camp_oauth_state';
const authCookieName = '__Host-camp_preview_gh_auth';
const oauthSecret = 'github-cookie-signing-secret';
const oauthPreviewEnv = { GITHUB_OAUTH_COOKIE_SECRET: oauthSecret, PREVIEW_ACCESS_TOKEN: secret };
const oauthParentEnv = {
	GITHUB_OAUTH_COOKIE_SECRET: oauthSecret,
	GITHUB_OAUTH_CLIENT_ID: 'client-id',
	GITHUB_OAUTH_CLIENT_SECRET: 'client-secret',
};

function preview(env = { PREVIEW_ACCESS_TOKEN: secret }) {
	const forwarded = [];
	let lookups = 0;
	const ctx = {
		get exports() {
			lookups++;
			return { CampPreviewContainer: { getByName: () => ({
				async fetch(request) {
					forwarded.push(request);
					return new Response('forwarded');
				},
			}) } };
		},
	};
	return {
		request(path, init) {
			return worker.fetch(new Request(new URL(path, origin), init), env, ctx);
		},
		forwarded,
		get lookups() { return lookups; },
	};
}

test('unauthenticated navigation, API, upgrades and health never look up the Durable Object', async () => {
	const edge = preview();
	const html = await edge.request('/notes/1?view=all', { headers: { Accept: 'text/html' } });
	assert.equal(html.status, 401);
	assert.equal(html.headers.get('Cache-Control'), 'no-store');
	assert.equal(html.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	assert.match(await html.text(), /<form method="post" action="\/_preview\/gate">/);
	for (const [path, headers] of [
		['/api/meta', { Accept: 'text/html' }],
		['/streaming', { Upgrade: 'websocket', Accept: 'text/html' }],
		['/_preview/health', { Authorization: 'Bearer wrong' }],
	]) {
		const denied = await edge.request(path, { headers });
		assert.equal(denied.status, 401);
		assert.deepEqual(await denied.json(), { error: 'PREVIEW_AUTH_REQUIRED' });
	}
	assert.equal(edge.lookups, 0);
});

test('unlock signs a host-bound cookie, and forwarding preserves the Misskey session', async () => {
	const edge = preview();
	const denied = await edge.request('/_preview/gate', { method: 'POST', body: new URLSearchParams({ token: 'wrong' }) });
	assert.equal(denied.status, 401);
	assert.match(await denied.text(), /访问令牌无效/);
	const unlocked = await edge.request('/_preview/gate', {
		method: 'POST', body: new URLSearchParams({ token: secret, next: '/notes/1?reply=yes#thread' }),
	});
	assert.equal(unlocked.status, 303);
	assert.equal(unlocked.headers.get('Location'), '/notes/1?reply=yes#thread');
	const setCookie = unlocked.headers.get('Set-Cookie');
	assert.match(setCookie, /; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=43200$/);
	const cookie = setCookie.split(';')[0];
	const [exp, signature] = cookie.slice(cookieName.length + 1).split('.');
	assert.ok(Number(exp) >= Math.floor(Date.now() / 1000) + 43_199);
	assert.equal(signature, createHmac('sha256', secret).update(`${new URL(origin).host}:${exp}`).digest('base64url'));
	assert.equal(edge.lookups, 0);

	const other = await edge.request(`${otherOrigin}/api/meta`, { headers: { Cookie: cookie } });
	assert.equal(other.status, 401);
	assert.equal(edge.lookups, 0);
	const expired = Math.floor(Date.now() / 1000) - 1;
	const expiredSig = createHmac('sha256', secret).update(`${new URL(origin).host}:${expired}`).digest('base64url');
	assert.equal((await edge.request('/api/meta', { headers: { Cookie: `${cookieName}=${expired}.${expiredSig}` } })).status, 401);

	const accepted = await edge.request('/api/meta', {
		headers: { Cookie: `theme=dark; ${cookie}; cs_session=keep; ${cookie}`, Authorization: 'Bearer cs_existing_session' },
	});
	assert.equal(accepted.status, 200);
	assert.equal(edge.forwarded[0].headers.get('Cookie'), 'theme=dark; cs_session=keep');
	assert.equal(edge.forwarded[0].headers.get('Authorization'), 'Bearer cs_existing_session');
	const bearer = await edge.request('/_preview/health', { headers: { Authorization: `Bearer ${secret}` } });
	assert.equal(bearer.status, 200);
	assert.equal(edge.forwarded[1].headers.has('Authorization'), false);

	const logout = await edge.request('/_preview/logout', { method: 'POST' });
	assert.equal(logout.status, 303);
	assert.equal(logout.headers.get('Location'), '/');
	assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0$/);
	assert.equal(edge.lookups, 2);
});

test('JSON unlock accepts only safe same-host relative destinations', async () => {
	const edge = preview();
	for (const next of ['https://other.example/', '//other.example/', '/\\other.example/', '/a/%2e%2e//other.example/', '/\t/other.example/']) {
		const response = await edge.request('/_preview/gate', {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: secret, next }),
		});
		assert.equal(response.status, 303);
		assert.equal(response.headers.get('Location'), '/');
	}
	assert.equal(edge.lookups, 0);
});

test('only loopback hosts permit local development without credentials', async () => {
	const edge = preview({});
	assert.equal((await edge.request('/_preview/health')).status, 401);
	assert.equal((await edge.request('https://snapshot-trekker-camp-preview.hepudding.workers.dev/')).status, 404);
	assert.equal((await edge.request(`${parent}/_preview/health`)).status, 404);
	assert.equal(edge.lookups, 0);
	assert.equal((await edge.request('http://localhost:8787/_preview/health')).status, 200);
	assert.equal(edge.lookups, 1);
});

test('OAuth blocks navigation, APIs, WebSockets, health, and the password form before the Durable Object', async () => {
	const edge = preview(oauthPreviewEnv);
	const res = await edge.request('/notes/1?reply=yes', { headers: { Accept: 'text/html' } });
	assert.equal(res.status, 302);
	const login = new URL(res.headers.get('Location'));
	assert.equal(login.origin + login.pathname, `${parent}/login`);
	assert.equal(login.searchParams.get('host'), previewHost);
	assert.equal(login.searchParams.get('next'), '/notes/1?reply=yes');
	const custom = await edge.request('https://pr52-trekker-camp-preview.example.workers.dev/', { headers: { Accept: 'text/html' } });
	assert.equal(new URL(custom.headers.get('Location')).origin, 'https://trekker-camp-preview.example.workers.dev');

	for (const [path, init] of [
		['/api/meta', { headers: { Accept: 'text/html' } }],
		['/streaming', { headers: { Upgrade: 'websocket', Accept: 'text/html' } }],
		['/_preview/health', { headers: { Authorization: 'Bearer wrong', Accept: 'text/html' } }],
		['/_preview/gate', { method: 'POST', body: new URLSearchParams({ token: secret }) }],
	]) {
		const denied = await edge.request(path, init);
		assert.equal(denied.status, 401);
		assert.deepEqual(await denied.json(), { error: 'GITHUB_OAUTH_REQUIRED' });
	}
	assert.equal(edge.lookups, 0);

	const bearer = await edge.request('/_preview/health', {
		headers: { Authorization: `Bearer ${secret}`, Cookie: `${authCookieName}=ignored; cs_session=keep` },
	});
	assert.equal(bearer.status, 200);
	assert.equal(edge.forwarded[0].headers.get('Authorization'), null);
	assert.equal(edge.forwarded[0].headers.get('Cookie'), 'cs_session=keep');
	assert.equal(edge.lookups, 1);
});

async function beginOAuth(edge, next = '/notes/1?reply=yes#thread') {
	const query = new URLSearchParams({ host: previewHost, next });
	const response = await edge.request(`${parent}/login?${query}`);
	assert.equal(response.status, 302);
	const authorize = new URL(response.headers.get('Location'));
	assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
	assert.equal(authorize.searchParams.get('client_id'), oauthParentEnv.GITHUB_OAUTH_CLIENT_ID);
	assert.equal(authorize.searchParams.get('redirect_uri'), `${parent}/callback`);
	assert.equal(authorize.searchParams.get('scope'), 'read:org');
	const state = authorize.searchParams.get('state');
	assert.ok(state);
	const cookie = response.headers.get('Set-Cookie');
	assert.equal(cookie, `${stateCookieName}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`);
	return { state, cookie: cookie.split(';')[0], callback: `${parent}/callback?code=abc&state=${encodeURIComponent(state)}` };
}

test('parent serves auth only and rejects foreign hosts, unsigned state, and missing state cookies', async () => {
	const edge = preview({ ...oauthParentEnv, PREVIEW_ACCESS_TOKEN: secret });
	assert.equal((await edge.request(parent)).status, 200);
	assert.equal((await edge.request(`${parent}/api/meta`, { headers: { Authorization: `Bearer ${secret}` } })).status, 404);
	assert.equal((await edge.request(`${parent}/login`, { method: 'POST' })).status, 404);
	for (const host of ['pr0-trekker-camp-preview.hepudding.workers.dev', 'pr52-trekker-camp-preview.example.workers.dev', `${previewHost}:443`, 'localhost']) {
		assert.equal((await edge.request(`${parent}/login?${new URLSearchParams({ host })}`)).status, 400);
	}
	const { state, callback } = await beginOAuth(edge);
	assert.equal((await edge.request(callback)).status, 400);
	const forged = `A${state}`;
	assert.equal((await edge.request(callback.replace(state, forged), { headers: { Cookie: `${stateCookieName}=${forged}` } })).status, 400);
	assert.equal((await edge.request(callback.replace(new URL(parent).host, 'trekker-camp-preview.example.workers.dev'), {
		headers: { Cookie: `${stateCookieName}=${state}` },
	})).status, 400);
	assert.equal(edge.lookups, 0);
});

test('GitHub callback grants active organization members and repository maintainers and rejects outsiders', async t => {
	for (const role of ['member', 'maintainer', 'outsider']) {
		await t.test(role, async subtest => {
			const github = subtest.mock.method(globalThis, 'fetch', async (url, init) => {
				if (url === 'https://github.com/login/oauth/access_token') {
					assert.equal(init.method, 'POST');
					assert.deepEqual(JSON.parse(init.body), {
						client_id: 'client-id', client_secret: 'client-secret', code: 'abc', redirect_uri: `${parent}/callback`,
					});
					return Response.json({ access_token: 'github-access-token' });
				}
				assert.equal(init.headers.Authorization, 'Bearer github-access-token');
				if (url === 'https://api.github.com/user') return Response.json({ login: role });
				if (url === 'https://api.github.com/user/memberships/orgs/stellasora-cafe') {
					return Response.json({ state: role === 'member' ? 'active' : 'pending' });
				}
				assert.equal(url, 'https://api.github.com/repos/stellasora-cafe/trekker-camp');
				return Response.json({ permissions: { pull: true, maintain: role === 'maintainer' } });
			});
			const auth = preview(oauthParentEnv);
			const { callback, cookie } = await beginOAuth(auth, role === 'maintainer' ? '/a/%2e%2e//other.example/' : undefined);
			const result = await auth.request(callback, { headers: { Cookie: cookie } });
			assert.equal(auth.lookups, 0);
			assert.equal(github.mock.callCount(), role === 'member' ? 3 : 4);
			if (role === 'outsider') {
				assert.equal(result.status, 403);
				assert.match(await result.text(), /无权访问旅人营地 PR 预览/);
				return;
			}

			assert.equal(result.status, 302);
			assert.match(result.headers.get('Set-Cookie'), /Max-Age=0$/);
			const complete = new URL(result.headers.get('Location'));
			assert.equal(complete.origin + complete.pathname, `${origin}/_preview/oauth-complete`);
			const ticket = complete.searchParams.get('ticket');
			const [body, signature] = ticket.split('.');
			const payload = JSON.parse(Buffer.from(body, 'base64url'));
			assert.equal(payload.login, role);
			assert.equal(payload.host, previewHost);
			assert.equal(signature, createHmac('sha256', oauthSecret).update(body).digest('base64url'));
			const now = Math.floor(Date.now() / 1000);
			assert.ok(payload.exp > now + 55 && payload.exp <= now + 60);
			const edge = preview(oauthPreviewEnv);
			assert.equal((await edge.request(`${otherOrigin}${complete.pathname}${complete.search}`)).status, 401);
			const expired = Buffer.from(JSON.stringify({ ...payload, exp: now - 1 })).toString('base64url');
			const expiredSignature = createHmac('sha256', oauthSecret).update(expired).digest('base64url');
			assert.equal((await edge.request(`${complete.pathname}?ticket=${expired}.${expiredSignature}`)).status, 401);
			const session = await edge.request(complete.href);
			assert.equal(session.status, 303);
			assert.equal(session.headers.get('Location'), role === 'maintainer' ? '/' : '/notes/1?reply=yes#thread');
			const setCookie = session.headers.get('Set-Cookie');
			assert.match(setCookie, /^__Host-camp_preview_gh_auth=.+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=43200$/);
			const sessionCookie = setCookie.split(';')[0];
			assert.equal((await edge.request(`${otherOrigin}/api/meta`, { headers: { Cookie: sessionCookie } })).status, 401);
			assert.equal((await edge.request('/api/meta', { headers: { Cookie: `${authCookieName}=${ticket}` } })).status, 401);
			const logout = await edge.request('/_preview/logout', { method: 'POST' });
			assert.equal(logout.status, 303);
			assert.equal(logout.headers.get('Location'), '/');
			assert.match(logout.headers.get('Set-Cookie'), /^__Host-camp_preview_gh_auth=;.*Max-Age=0$/);
			assert.equal(edge.lookups, 0);
			const authorized = await edge.request('/streaming', {
				headers: { Upgrade: 'websocket', Cookie: `${sessionCookie}; cs_session=keep; ${sessionCookie}`, Authorization: 'Bearer cs_app_token' },
			});
			assert.equal(authorized.status, 200);
			assert.equal(edge.forwarded[0].headers.get('Cookie'), 'cs_session=keep');
			assert.equal(edge.forwarded[0].headers.get('Authorization'), 'Bearer cs_app_token');
			assert.equal(edge.forwarded[0].headers.get('Upgrade'), 'websocket');
			assert.equal(edge.lookups, 1);
		});
	}
});

test('the preview fetch prelude includes access cookies on same-origin requests without leaking cross-origin', async () => {
	const scope = {
		Request,
		URL,
		location: { origin, href: `${origin}/` },
		fetch: (input, init) => init?.credentials ?? (input instanceof Request ? input.credentials : undefined),
	};
	runInNewContext(readFileSync(new URL('../preview-vault-browser.js', import.meta.url), 'utf8'), scope);
	const init = { credentials: 'omit' };
	assert.equal(scope.fetch('/api/meta', init), 'same-origin');
	assert.equal(scope.fetch(`${origin}/api/emojis`, init), 'same-origin');
	assert.equal(scope.fetch(new URL('/api/signin-flow', origin), init), 'same-origin');
	assert.equal(scope.fetch(new Request(`${origin}/heartlink-vault/v1/nodes/cf/witness/freshness`), init), 'same-origin');
	assert.equal(scope.fetch(new Request(`${origin}/api/meta`, { method: 'POST', credentials: 'omit' })), 'same-origin');
	assert.equal(scope.fetch('https://other.example/api/meta', init), 'omit');
	assert.equal(scope.fetch(new Request('https://other.example/heartlink-vault/v1/nodes/cf/hello'), init), 'omit');
	assert.equal(scope.fetch(`blob:${origin}/00000000-0000-0000-0000-000000000000`, init), 'omit');
	assert.equal(init.credentials, 'omit');
});
