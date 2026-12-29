/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'vitest';
import pkceChallenge from 'pkce-challenge';
import { parse } from 'node-html-parser';
import { api, origin, port, signup } from '../utils.js';
import type { UserToken } from '../utils.js';

const server = `http://127.0.0.1:${port}`;
const scope = 'read:game-profiles write:game-profiles';

async function authorize(user: UserToken) {
	const meta = await fetch(server + '/oauth/noyabox.json');
	assert.equal(meta.status, 200);
	const { client_id, redirect_uris, logo_uri } = await meta.json() as { client_id: string; redirect_uris: string[]; logo_uri: string };
	assert.equal(logo_uri, origin + '/client-assets/camp/branding/noyabox-v1.png');
	assert.equal(client_id, origin + '/oauth/noyabox.json');
	const redirect_uri = 'http://127.0.0.1:47631/callback';
	assert.ok(redirect_uris.includes(redirect_uri));
	const { code_challenge, code_verifier } = await pkceChallenge(64);
	const params = { client_id, redirect_uri, code_challenge, code_challenge_method: 'S256', response_type: 'code', scope, state: 'camp-test' };
	const start = (uri: string, requested = scope) => fetch(server + '/oauth/authorize?' + new URLSearchParams({ ...params, redirect_uri: uri, scope: requested }), { redirect: 'manual' });
	assert.equal((await start(redirect_uri + '/extra')).status, 400);
	const unrelated = await start(redirect_uri, scope + ' read:account');
	assert.equal(unrelated.status, 302);
	assert.equal(new URL(unrelated.headers.get('location')!).searchParams.get('error'), 'invalid_scope');

	async function decide(cancel: string) {
		const response = await start(redirect_uri);
		assert.equal(response.status, 200);
		const page = parse(await response.text());
		assert.equal(page.querySelector('meta[name="misskey:oauth:scope"]')?.attributes.content, scope);
		assert.equal(page.querySelector('meta[name="misskey:oauth:client-name"]')?.attributes.content, '尘沙工具箱 / NoyaBox');
		const logo = page.querySelector('meta[name="misskey:oauth:client-logo"]')?.attributes;
		assert.equal(logo?.content, logo_uri);
		assert.equal(logo?.['data-local'], 'true');
		const transaction = page.querySelector('meta[name="misskey:oauth:transaction-id"]')?.attributes.content;
		assert.ok(transaction);
		const decision = await fetch(server + '/oauth/decision', {
			method: 'POST', body: new URLSearchParams({ transaction_id: transaction, login_token: user.token, cancel }),
			redirect: 'manual',
		});
		assert.equal(decision.status, 302);
		const location = new URL(decision.headers.get('location')!);
		assert.equal(location.origin + location.pathname, redirect_uri);
		assert.equal(location.searchParams.get('state'), 'camp-test');
		assert.equal(location.searchParams.get('iss'), origin);
		return location.searchParams;
	}

	assert.equal((await decide('cancel')).get('error'), 'access_denied');
	const code = (await decide('')).get('code');
	assert.ok(code);
	const token = await fetch(server + '/oauth/token', {
		method: 'POST',
		headers: { 'X-Camp-Client': 'third-party-v1' },
		body: new URLSearchParams({ client_id, redirect_uri, code, code_verifier, grant_type: 'authorization_code' }),
	});
	assert.equal(token.status, 200);
	const data = await token.json() as { access_token: string; scope: string };
	assert.equal(data.scope, scope);
	return { token: data.access_token, bearer: true };
}

const uid = '123456789';
const groups = (start: number, count: number) => Array.from({ length: count }, (_, index) => ({
	category: 1, gid: 10001, time: 1700000000 + start + index, ids: [10, 21, 35, 77, 10, 22, 13, 17, 13, 21],
}));

describe('NoyaBox game profiles', () => {
	// Optional cross-repository test. The child receives only a scoped token for a
	// disposable fixture over its private pipe, never a real user session.
	const binary = process.env.NOYABOX_INTEGRATION_BIN;
	if (binary) {
		test('NoyaBox Go worker restores independent devices against the running backend', async () => {
			const owner = await signup();
			const client = await authorize(owner);
			try {
				await new Promise<void>((resolve, reject) => {
					const child = spawn(binary, ['-test.run=^TestCampBackendIntegration$', '-test.v', '-test.timeout=40s'], {
						windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'],
					});
					child.once('error', reject);
					child.once('exit', code => code === 0 ? resolve() : reject(new Error('NoyaBox integration failed')));
					child.stdin.on('error', reject);
					child.stdin.end(JSON.stringify({ port, ownerId: owner.id, token: client.token }));
				});
			} finally {
				await api('i/revoke-token', { token: client.token }, client);
			}
		});
	}

	test('native OAuth, six regions, independent bindings, merge, restore and revocation', async () => {
		const owner = await signup();
		const second = await signup();
		const client = await authorize(owner);
		const binding = { region: 'cn', uid } as const;
		const first = await api('game-profiles/bind', binding, client);
		assert.equal(first.status, 200);
		const { id, revision } = first.body;
		const key = { id, revision };
		assert.equal((await api('game-profiles/bind', binding, client)).body.id, id);
		for (const region of ['bili', 'jp', 'tw', 'intl', 'kr'] as const) {
			const result = await api('game-profiles/bind', { region, uid }, client);
			assert.equal(result.status, 200);
			assert.notEqual(result.body.id, id);
		}
		await api('game-profiles/bind', { region: 'cn', uid: '987654321' }, client);
		const list = await api('game-profiles/list', {}, client);
		assert.equal(list.body.ownerId, owner.id);
		assert.equal(new Set(list.body.profiles.map(row => row.id)).size, 7);
		assert.equal(list.headers.get('cache-control'), 'no-store');
		const other = await api('game-profiles/bind', binding, second);
		assert.notEqual(other.body.id, id);
		assert.equal((await api('game-profiles/sync', key, second)).status, 409);
		assert.equal((await api('game-profiles/unbind', key, second)).status, 409);
		const denied = await api('game-profiles/update', { ...key, primary: true }, client);
		assert.equal(denied.status, 400);
		assert.equal((denied.body as unknown as { error: { code: string } }).error.code, 'ACCESS_DENIED');

		const now = Date.now();
		const profile = { nickname: 'Morning', level: 51, signature: 'hello', members: [{ id: 166, skinId: 1, level: 90 }], titles: [{ id: 51 }, { id: 0 }] };
		const original = await api('game-profiles/sync', { ...key, profileAt: now, profile, history: groups(0, 30) }, client);
		assert.equal(original.status, 200);
		const history = groups(26, 5).map(group => ({ ...group, ids: group.ids.reverse() }));
		const increment = { ...key, history, profileAt: now - 5, profile: { nickname: 'Old', avatarId: 1 } };
		const merged = await api('game-profiles/sync', increment, client);
		assert.equal(merged.body.history.length, 31);
		assert.deepEqual(merged.body.history[26].ids, original.body.history[26].ids);
		assert.equal(merged.body.profile?.nickname, 'Morning');
		assert.equal(merged.body.profile?.avatarId, 1);
		assert.deepEqual((await api('game-profiles/sync', increment, client)).body, merged.body);
		assert.deepEqual((await api('game-profiles/sync', key, owner)).body, merged.body);
		assert.equal((await api('game-profiles/sync', { ...key, profile: { signature: '' } }, client)).status, 400);
		const clear = await api('game-profiles/sync', { ...key, profileAt: now + 1, profile: { signature: '', titles: [] } }, client);
		assert.equal(clear.body.profile?.signature, '');
		assert.deepEqual(clear.body.profile?.titles, []);
		assert.equal(clear.body.profile?.level, 51);
		const concurrent = await Promise.all([
			api('game-profiles/sync', { ...key, profileAt: now + 3, profile: { nickname: 'Latest' } }, owner),
			api('game-profiles/sync', { ...key, profileAt: now + 2, profile: { level: 52 } }, client),
		]);
		assert.ok(concurrent.every(r => r.status === 200));
		const restored = (await api('game-profiles/sync', key, client)).body;
		assert.equal(restored.profile?.level, 52);
		assert.equal(restored.profile?.nickname, 'Latest');

		assert.equal((await api('game-profiles/delete', key, owner)).status, 409);
		assert.equal((await api('game-profiles/unbind', key, client)).status, 204);
		assert.equal((await api('game-profiles/sync', increment, client)).status, 409);
		const rebound = (await api('game-profiles/bind', binding, client)).body;
		assert.equal(rebound.id, id);
		assert.notEqual(rebound.revision, revision);
		assert.equal((await api('game-profiles/sync', { id, revision: rebound.revision }, client)).body.history.length, 31);
		assert.equal((await api('game-profiles/unbind', { id, revision: rebound.revision }, client)).status, 204);
		const retained = (await api('game-profiles/list', {}, client)).body.profiles.find(row => row.id === id);
		assert.equal(retained?.active, false);
		assert.equal((await api('game-profiles/delete', { id, revision: retained.revision }, owner)).status, 204);
		assert.equal((await api('game-profiles/sync', increment, client)).status, 409);
		assert.notEqual((await api('game-profiles/bind', binding, client)).body.id, id);
		assert.equal((await api('i/revoke-token', { token: client.token }, client)).status, 204);
		assert.equal((await api('game-profiles/list', {}, client)).status, 401);
	});

	test('partial roster reads cannot drop travelers or advance the last complete observation', async () => {
		const owner = await signup();
		const { id, revision } = (await api('game-profiles/bind', { region: 'kr', uid }, owner)).body;
		const key = { id, revision };
		const now = Date.now();
		const entries = [1, 2, 3, 4, 5, 6].map(n => ({ id: n, name: 'Traveler ' + n, level: n, exp: 1, need: 5, ratio: 0.2, favorite: false }));
		const initial = entries.slice(0, 5);
		const full = await api('game-profiles/sync', { ...key, affinity: initial, affinityAt: now }, owner);
		assert.deepEqual(full.body.affinity, initial);
		for (const partial of [entries.slice(0, 2), entries.slice(1)]) {
			const result = await api('game-profiles/sync', {
				...key, affinity: partial, affinityAt: now + 2, profile: { level: 58 }, profileAt: now + 2,
			}, owner);
			assert.equal(result.status, 200);
			assert.deepEqual(result.body.affinity, initial);
			assert.equal(result.body.affinityAt, now);
			assert.equal(result.body.profile?.level, 58);
		}
		const merged = await api('game-profiles/sync', { ...key, affinity: entries, affinityAt: now + 1 }, owner);
		assert.deepEqual(merged.body.affinity, entries);
		assert.equal(merged.body.affinityAt, now + 1);
	});

	test('sync, restore and history views anonymize three-star slots without changing totals', async () => {
		const owner = await signup();
		const { id, revision } = (await api('game-profiles/bind', { region: 'jp', uid }, owner)).body;
		const key = { id, revision };
		const first = { category: 1, gid: 10110, time: 1800000000, ids: [211006, 110, 212003, 103] };
		const sent = await api('game-profiles/sync', { ...key, history: [first] }, owner);
		const masked = [{ ...first, ids: [999, 110, 999, 103] }];
		assert.deepEqual(sent.body.history, masked);
		for (const history of [masked, [{ ...first, ids: [...first.ids].reverse() }]]) {
			assert.deepEqual((await api('game-profiles/sync', { ...key, history }, owner)).body.history, masked);
		}
		const detail = (await api('game-profiles/show', { userId: owner.id, cardId: id }, owner)).body.profiles[0];
		assert.deepEqual(detail.history, masked);
		assert.equal(detail.stats?.total, 4);
	});

	test('server filters identity, linked fields, cards and details even with explicit previews and old URLs', async () => {
		const owner = await signup();
		const follower = await signup();
		const guest = await signup();
		await api('following/create', { userId: owner.id }, follower);
		const { id, revision } = (await api('game-profiles/bind', { region: 'cn', uid }, owner)).body;
		const key = { id, revision };
		await api('game-profiles/bind', { region: 'bili', uid }, owner);
		const now = Date.now();
		const affinity = [{ id: 1, name: 'Traveler', level: 2, exp: 8, need: 10, ratio: 0.8, favorite: true }];
		const profile = { nickname: 'Public', signature: 'Hidden', avatarId: 11, frameId: 999, titlePrefix: 123 };
		assert.equal((await api('game-profiles/sync', { ...key, profile, profileAt: now, history: groups(0, 1), affinity, affinityAt: now }, owner)).status, 200);
		const url = { userId: owner.id, cardId: id };
		assert.deepEqual((await api('game-profiles/show', url)).body.profiles, []);
		const update = await api('game-profiles/update', {
			...key, visibility: { card: 'public', nickname: 'public', stats: 'public', ranking: 'public', uid: 'followers', affinity: 'followers' },
		}, owner);
		assert.equal(update.status, 204);
		const response = await api('game-profiles/show', { userId: owner.id });
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.deepEqual(response.body.profiles, [{
			id, active: true, primary: true, available: ['ranking'], profile: { nickname: 'Public' },
			stats: { total: 10, pools: [{ category: 1, count: 10 }] }, ranking: [{ id: 1, name: 'Traveler', level: 2 }],
		}]);
		assert.deepEqual((await api('game-profiles/show', { ...url, audience: 'followers' }, guest)).body, response.body);
		assert.deepEqual((await api('game-profiles/show', { ...url, audience: 'public' }, owner)).body, response.body);
		const detail = (await api('game-profiles/show', url, follower)).body.profiles[0];
		assert.deepEqual(detail.affinity, affinity);
		assert.equal(detail.uid, uid);
		assert.equal(detail.history, undefined);
		const summary = (await api('game-profiles/show', { ...url, summary: true }, follower)).body.profiles[0];
		assert.equal(summary.ranking, undefined);
		assert.equal(summary.affinity, undefined);
		assert.deepEqual(summary.available, ['affinity', 'ranking']);
		assert.equal((await api('game-profiles/unbind', key, owner)).status, 204);
		assert.deepEqual((await api('game-profiles/show', url, follower)).body.profiles, []);
		await api('game-profiles/bind', { region: 'cn', uid }, owner);
		assert.deepEqual((await api('game-profiles/show', url, follower)).body.profiles, []);
	});
});
