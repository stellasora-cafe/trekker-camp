/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { chmod } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import Fastify from 'fastify';
import { NestFactory } from '@nestjs/core';
import { MainModule } from '@/MainModule.js';
import { NestLogger } from '@/NestLogger.js';
import { HeartlinkCaseKeyService } from '@/core/heartlink/HeartlinkCaseKeyService.js';
import { HeartlinkAbuseService } from '@/core/heartlink/HeartlinkAbuseService.js';
import { enterModerationProcess, isCaseEndpoint } from '@/core/heartlink/moderation-transport.js';
import { ApiCallService, resolveApiEndpoint } from '@/server/api/ApiCallService.js';
import endpoints from '@/server/api/endpoints.js';

export async function serve() {
	const socket = process.env.HEARTLINK_MODERATION_SOCKET;
	if (!socket || !isAbsolute(socket) || !process.env.HEARTLINK_CASE_KEYS_DIR || !isAbsolute(process.env.HEARTLINK_CASE_KEYS_DIR)) {
		throw new Error('An absolute moderation socket and separate case key volume are required.');
	}
	if (process.env.NODE_ENV !== 'test' && !process.env.HEARTLINK_MODERATION_SEED) throw new Error('The moderation signing key is required.');
	enterModerationProcess();
	process.umask(0o007);
	const app = await NestFactory.createApplicationContext(MainModule, { logger: new NestLogger() });
	await app.get(HeartlinkCaseKeyService).recover();
	const api = app.get(ApiCallService);
	const abuse = app.get(HeartlinkAbuseService);
	const server = Fastify({ trustProxy: true, logger: false, bodyLimit: 3 * 1024 * 1024 });
	for (const ep of endpoints.filter(e => isCaseEndpoint(e.name, { encryptionVersion: 1 }))) {
		const endpoint = resolveApiEndpoint({ ...ep, exec: app.get('ep:' + ep.name).exec });
		const isReportAbuse = ep.name === 'users/report-abuse';
		for (const prefix of ['/api/', '/api/client/']) {
			server.post<{ Body: Record<string, unknown>; Querystring: Record<string, unknown> }>(prefix + ep.name, async (request, reply) => {
				if (isReportAbuse && request.body?.encryptionVersion !== 1 && !request.body?.operation) return reply.code(404).send();
				await api.handleRequest(endpoint, request, reply);
				return reply;
			});
		}
	}
	await server.listen({ path: socket });
	if (process.platform !== 'win32') await chmod(socket, 0o660);
	let cleaning: Promise<void> | undefined;

	function clean() {
		cleaning ??= abuse.purge().catch(() => { process.stderr.write('Heartlink case cleanup failed.\n'); }).finally(() => { cleaning = undefined; });
	}

	clean();
	const cleaner = setInterval(clean, 60000);

	async function stop() {
		clearInterval(cleaner);
		await server.close(); await cleaning; await app.close();
	}

	process.once('SIGTERM', () => { void stop(); });
	process.once('SIGINT', () => { void stop(); });
}
