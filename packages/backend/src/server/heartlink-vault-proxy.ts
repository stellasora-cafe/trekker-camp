/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { encodeCbor } from '@trekker-camp/heartlink-crypto';
import { BodyLimitExceeded, createVaultBlindProxyHandler, readBodyBytes } from '@trekker-camp/heartlink-vault';
import type { FastifyInstance } from 'fastify';
import { IsNull } from 'typeorm';
import type { DataSource } from 'typeorm';
import { HeartlinkDevice, HeartlinkIdentity } from '@/models/_.js';
import type { HeartlinkKeyService } from '@/core/heartlink/HeartlinkKeyService.js';
import { integer, pair, tuple, unpack } from '@/core/heartlink/protocol.js';

export interface HeartlinkVaultProxyOptions {
	db?: DataSource;
	keys?: HeartlinkKeyService;
}

const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

export async function registerHeartlinkVaultProxy(server: FastifyInstance, options: HeartlinkVaultProxyOptions = {}) {
	server.removeAllContentTypeParsers();
	server.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_request, body, done) => done(null, body));
	const { HEARTLINK_VAULT_VPS_URL: vps, HEARTLINK_VAULT_CF_URL: cf, HEARTLINK_VAULT_VERCEL_URL: vercel } = process.env;
	const proxy = vps && cf && vercel ? createVaultBlindProxyHandler({ vps, cf, vercel }) : null;
	server.route<{ Params: { userId: string; role: string; keyId: string } }>({
		method: 'GET',
		url: '/heartlink-vault/v1/directory-key/:userId/:role/:keyId',
		async handler(req, reply) {
			const { db, keys } = options;
			if (!db || !keys) return reply.code(503).send();
			const { userId, role, keyId } = req.params;
			if (!idPattern.test(userId) || !idPattern.test(keyId) || (role !== 'management' && role !== 'full-device')) {
				return reply.code(400).send();
			}
			const now = Date.now();
			try {
				const identity = await db.manager.findOneBy(HeartlinkIdentity, { userId, status: 'active' });
				if (!identity) return reply.code(404).send();
				let publicKey: readonly [Uint8Array, Uint8Array];
				if (role === 'management') {
					if (keyId !== userId) return reply.code(404).send();
					publicKey = pair(unpack(identity.ik));
				} else {
					const device = await db.manager.findOneBy(HeartlinkDevice, {
						userId,
						identityGen: identity.identityGen,
						deviceId: keyId,
						kind: 'full',
						revokedAt: IsNull(),
					});
					if (!device) return reply.code(404).send();
					const [certBody] = tuple(unpack(device.ownerCert), 2);
					const cert = tuple(certBody, 9);
					if (integer(cert[6]) > now || now >= integer(cert[7])) return reply.code(404).send();
					publicKey = pair(unpack(device.signPk));
				}
				const body = [userId, role, keyId, publicKey, now, now + 60000] as const;
				const signed = encodeCbor([body, keys.signAuthorizedKey(body)]);
				return reply
					.code(200)
					.header('content-type', 'application/cbor')
					.header('cache-control', 'no-store')
					.send(Buffer.from(signed));
			} catch {
				return reply.code(404).send();
			}
		},
	});
	server.route<{ Body: Buffer }>({
		method: ['GET', 'POST'],
		url: '/heartlink-vault/v1/nodes/:nodeId/*',
		bodyLimit: 1024 * 1024,
		async handler(req, reply) {
			if (!proxy) return reply.code(503).send();
			const headers = new Headers();
			for (const key of ['connection', 'content-type', 'x-heartlink-user']) {
				const value = req.headers[key];
				if (typeof value === 'string') headers.set(key, value);
			}
			const response = await proxy(new Request('https://localhost' + req.raw.url, {
				method: req.method, headers, body: req.method === 'POST' && req.body ? new Uint8Array(req.body) : undefined,
				signal: AbortSignal.timeout(20000),
			}));
			try {
				const body = response.body ? Buffer.from(await readBodyBytes(response)) : undefined;
				response.headers.forEach((value, key) => reply.header(key, value));
				return reply.code(response.status).send(body);
			} catch (error) {
				return reply.code(error instanceof BodyLimitExceeded ? 413 : 502).send();
			}
		},
	});
}
