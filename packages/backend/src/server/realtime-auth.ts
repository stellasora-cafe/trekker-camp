/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { CacheService } from '@/core/CacheService.js';
import type { RoleService } from '@/core/RoleService.js';
import type { BlockingsRepository, ClientSessionsRepository, MiMeta, UsersRepository } from '@/models/_.js';
import { desktopUpdateRequired } from './desktop-compatibility.js';
import { type AuthenticateService, AuthenticationError } from './api/AuthenticateService.js';

type RequestBody = {
	token?: string;
	protocol?: string;
	clientApi: boolean;
	desktopVersion?: string;
	hostApi?: string;
};

type Dependencies = {
	auth: Pick<AuthenticateService, 'authenticate'>;
	roles: Pick<RoleService, 'getUserPolicies'>;
	cache: {
		userMutingsCache: Pick<CacheService['userMutingsCache'], 'fetch'>;
		renoteMutingsCache: Pick<CacheService['renoteMutingsCache'], 'fetch'>;
	};
	sessions: Pick<ClientSessionsRepository, 'findOneBy'>;
	blockings: Pick<BlockingsRepository, 'find'>;
	users: Pick<UsersRepository, 'findOneBy'>;
	meta: Pick<MiMeta, 'ugcVisibilityForVisitor'>;
	version: string;
};

const unauthorized = { ok: false };
const revoked = { ok: false, revoked: true };
const suspended = { ok: false, suspended: true };
const hash = (value: string) => createHash('sha256').update(value).digest();

export function registerRealtimeAuth(fastify: FastifyInstance, secret: string, deps: Dependencies): void {
	if (!secret) return;
	const expected = hash(secret);
	fastify.post<{ Body: RequestBody }>('/_internal/realtime-auth', { bodyLimit: 8192 }, async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		const supplied = request.headers['x-camp-internal-secret'];
		if (typeof supplied !== 'string' || !timingSafeEqual(hash(supplied), expected)) {
			return reply.code(401).send(unauthorized);
		}

		const { token, protocol, clientApi, desktopVersion, hostApi } = request.body ?? {};
		if (typeof clientApi !== 'boolean'
			|| (token !== undefined && (typeof token !== 'string' || token.length > 4096))
			|| (protocol !== undefined && typeof protocol !== 'string')
			|| (desktopVersion !== undefined && typeof desktopVersion !== 'string')
			|| (hostApi !== undefined && typeof hostApi !== 'string')) {
			return reply.code(400).send(unauthorized);
		}
		if (clientApi) {
			const incompatible = desktopUpdateRequired({
				'x-camp-desktop-version': desktopVersion,
				'x-camp-host-api': hostApi,
			}, deps.version);
			if (incompatible) return reply.code(426).send(incompatible);
		}
		if ((clientApi || token !== undefined || protocol !== undefined) && protocol !== (clientApi ? 'desktop-v1' : 'web-v1')) {
			return unauthorized;
		}
		if (token === undefined) {
			const { ltlAvailable } = await deps.roles.getUserPolicies(null);
			return { ok: true, canLtl: ltlAvailable && deps.meta.ugcVisibilityForVisitor !== 'none' };
		}

		const isSession = /^cs_[A-Za-z0-9_-]{43}$/.test(token);
		let result;
		try {
			result = await deps.auth.authenticate(token, protocol, clientApi);
		} catch (error) {
			if (!(error instanceof AuthenticationError)) throw error;
		}
		const [authenticated, app, sessionId] = result ?? [];
		if (app) return unauthorized;

		// The realtime gateway can reconnect after a Redis gap. Check persisted
		// state even when AuthenticateService returns a cached session or user.
		const session = isSession ? await deps.sessions.findOneBy({ tokenHash: hash(token).toString('hex') }) : null;
		if (isSession && !session) return revoked;
		if (session && session.kind !== (clientApi ? 'desktop' : 'web')) return unauthorized;
		const userId = session?.userId ?? authenticated?.id;
		if (!userId) return unauthorized;
		const user = await deps.users.findOneBy({ id: userId });
		if (!user || user.host !== null || user.isDeleted || user.isSuspended) return suspended;
		if (!authenticated || authenticated.id !== user.id || (session ? session.id !== sessionId : user.token !== token)) {
			return unauthorized;
		}

		const { ltlAvailable } = await deps.roles.getUserPolicies(userId);
		const [blockedBy, muted, mutedRenotes] = ltlAvailable ? await Promise.all([
			deps.blockings.find({ select: { blockerId: true }, where: { blockeeId: userId } }),
			deps.cache.userMutingsCache.fetch(userId),
			deps.cache.renoteMutingsCache.fetch(userId),
		]) : [];
		return { ok: true, userId, sessionId, canLtl: ltlAvailable, blockedBy: blockedBy?.map(block => block.blockerId) ?? [], muted: [...muted ?? []], mutedRenotes: [...mutedRenotes ?? []] };
	});
}
