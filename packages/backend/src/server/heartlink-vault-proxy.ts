/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { BodyLimitExceeded, createVaultBlindProxyHandler, readBodyBytes } from '@trekker-camp/heartlink-vault';
import type { FastifyInstance } from 'fastify';

export async function registerHeartlinkVaultProxy(server: FastifyInstance) {
	server.removeAllContentTypeParsers();
	server.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_request, body, done) => done(null, body));
	const { HEARTLINK_VAULT_VPS_URL: vps, HEARTLINK_VAULT_CF_URL: cf, HEARTLINK_VAULT_VERCEL_URL: vercel } = process.env;
	const proxy = vps && cf && vercel ? createVaultBlindProxyHandler({ vps, cf, vercel }) : null;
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
