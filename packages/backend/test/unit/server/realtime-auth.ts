/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationError } from '@/server/api/AuthenticateService.js';
import { registerRealtimeAuth } from '@/server/realtime-auth.js';

const token = 'cs_' + 'a'.repeat(43);
const secret = 'test-internal-secret';
const user = { id: 'alice', host: null, isDeleted: false, isSuspended: false };
const session = { id: 'web-session', userId: user.id, kind: 'web' };

function setup() {
	const fastify = Fastify();
	const fetch = vi.fn().mockResolvedValue(new Set(['excluded']));
	const deps = {
		auth: { authenticate: vi.fn().mockResolvedValue([user, null, session.id]) },
		roles: { getUserPolicies: vi.fn().mockResolvedValue({ ltlAvailable: true }) },
		cache: { userMutingsCache: { fetch }, renoteMutingsCache: { fetch } },
		sessions: { findOneBy: vi.fn().mockResolvedValue(session) },
		blockings: { find: vi.fn().mockResolvedValue([{ blockerId: 'excluded' }]) },
		users: { findOneBy: vi.fn().mockResolvedValue(user) },
		meta: { ugcVisibilityForVisitor: 'all' as const },
		version: '1.0.0',
	};
	return { fastify, deps };
}

describe('internal realtime authentication', () => {
	const url = '/_internal/realtime-auth';
	let target: ReturnType<typeof setup>;
	afterEach(async () => { await target.fastify.close(); });

	function request(payload: object, key = secret) {
		return target.fastify.inject({ url, method: 'POST', headers: { 'x-camp-internal-secret': key }, payload });
	}

	it('mounts only with a secret and rejects requests before touching authentication', async () => {
		target = setup();
		registerRealtimeAuth(target.fastify, '', target.deps);
		expect((await request({ clientApi: false })).statusCode).toBe(404);
		await target.fastify.close();
		target = setup();
		registerRealtimeAuth(target.fastify, secret, target.deps);
		expect((await request({ clientApi: false }, 'wrong')).statusCode).toBe(401);
		expect((await request({ clientApi: 'invalid' })).statusCode).toBe(400);
		expect(target.deps.auth.authenticate).not.toHaveBeenCalled();
		expect(target.deps.roles.getUserPolicies).not.toHaveBeenCalled();
	});

	it('verifies the first-party session, current user and roles and returns only stream policy', async () => {
		target = setup();
		registerRealtimeAuth(target.fastify, secret, target.deps);
		const res = await request({ token, protocol: 'web-v1', clientApi: false });
		expect(res.json()).toEqual({
			ok: true,
			userId: user.id,
			sessionId: session.id,
			canLtl: true,
			blockedBy: ['excluded'],
			muted: ['excluded'],
			mutedRenotes: ['excluded'],
		});
		expect(res.headers['cache-control']).toBe('no-store');
		expect(target.deps.auth.authenticate).toHaveBeenCalledWith(token, 'web-v1', false);
		expect(target.deps.sessions.findOneBy).toHaveBeenCalledWith({ tokenHash: createHash('sha256').update(token).digest('hex') });
		expect(target.deps.roles.getUserPolicies).toHaveBeenCalledWith(user.id);
	});

	it('applies guest policy and desktop compatibility and rejects third-party protocols', async () => {
		target = setup();
		registerRealtimeAuth(target.fastify, secret, target.deps);
		expect((await request({ clientApi: false })).json()).toEqual({ ok: true, canLtl: true });
		expect(target.deps.roles.getUserPolicies).toHaveBeenCalledWith(null);
		expect((await request({ token, protocol: 'third-party-v1', clientApi: false })).json()).toEqual({ ok: false });
		expect((await request({ token, protocol: 'desktop-v1', clientApi: true })).statusCode).toBe(426);
		const desktop = { token, protocol: 'desktop-v1', clientApi: true, desktopVersion: '0.1.0', hostApi: '2' };
		expect((await request(desktop)).json()).toEqual({ ok: false });
		target.deps.sessions.findOneBy.mockResolvedValueOnce({ ...session, kind: 'desktop' });
		expect((await request(desktop)).json()).toMatchObject({ ok: true, sessionId: session.id });
	});

	it('detects revoked cached sessions, suspended users and invalid tokens', async () => {
		target = setup();
		registerRealtimeAuth(target.fastify, secret, target.deps);
		const web = { token, protocol: 'web-v1', clientApi: false };
		target.deps.sessions.findOneBy.mockResolvedValueOnce(null);
		expect((await request(web)).json()).toEqual({ ok: false, revoked: true });
		target.deps.auth.authenticate.mockRejectedValueOnce(new AuthenticationError('invalid session'));
		target.deps.users.findOneBy.mockResolvedValueOnce({ ...user, isSuspended: true });
		expect((await request(web)).json()).toEqual({ ok: false, suspended: true });
		target.deps.users.findOneBy.mockResolvedValueOnce({ ...user, isDeleted: true });
		expect((await request(web)).json()).toEqual({ ok: false, suspended: true });
		target.deps.auth.authenticate.mockRejectedValueOnce(new AuthenticationError('invalid token'));
		expect((await request({ ...web, token: 'cs_malformed' })).json()).toEqual({ ok: false });
	});
});
