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

const origin = 'https://pr51-tcweb-sscafe.pudcraft.app';
const secret = 'local-edge-test-token';
const cookieName = '__Host-camp_preview_gate';

function preview() {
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
		request(path, init, token = secret) {
			return worker.fetch(new Request(new URL(path, origin), init), { PREVIEW_ACCESS_TOKEN: token }, ctx);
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

	const other = await edge.request('https://pr52-tcweb-sscafe.pudcraft.app/api/meta', { headers: { Cookie: cookie } });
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
	assert.equal((await edge.request('/_preview/health', {}, '')).status, 200);
});

test('the preview Heartlink web worker includes access cookies only on its same-origin vault paths', async () => {
	const scope = { Request, URL, location: { origin }, fetch: (_input, init) => init.credentials };
	runInNewContext(readFileSync(new URL('../preview-vault-browser.js', import.meta.url), 'utf8'), scope);
	const init = { credentials: 'omit' };
	assert.equal(scope.fetch(new Request(`${origin}/heartlink-vault/v1/nodes/cf/witness/freshness`), init), 'same-origin');
	assert.equal(scope.fetch(new Request(`${origin}/api/meta`), init), 'omit');
	assert.equal(scope.fetch(new Request('https://other.example/heartlink-vault/v1/nodes/cf/hello'), init), 'omit');
	assert.equal(init.credentials, 'omit');
});
