/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { ApiCallService, resolveApiEndpoint } from '@/server/api/ApiCallService.js';
import Ping, { meta as pingMeta, paramDef as pingParams } from '@/server/api/endpoints/ping.js';
import Logger from '@/logger.js';
import { envOption } from '@/env.js';
import { logManager } from '@/logging/logging-runtime.js';
import { PrettyConsoleBackend } from '@/logging/PrettyConsoleBackend.js';
import type { LogBackend } from '@/logging/LogBackend.js';
import type { LogRecord } from '@/logging/types.js';

/** API失敗ログを確認するための最小Fastify応答を作成します。 */
function createReply() {
	return {
		code: vi.fn(),
		header: vi.fn(),
		send: vi.fn(),
	};
}

/** APIサービスの依存関係を最小限の仮実装へ差し替えます。 */
function createService() {
	const authenticateService = {
		authenticate: vi.fn().mockResolvedValue([null, null]),
	};
	const telemetryService = {
		tracingEnabled: false,
		startSpan: vi.fn((_name: string, callback: () => unknown) => callback()),
		captureMessage: vi.fn(),
	};
	const apiLoggerService = { logger: new Logger('api') };

	const service = new ApiCallService(
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		authenticateService as never,
		{} as never,
		{} as never,
		apiLoggerService as never,
		telemetryService as never,
		{} as never,
	);
	return { service, telemetryService, authenticateService };
}

describe('ApiCallService structured error logging', () => {
	test('redacts API credentials and serializes the endpoint error', async () => {
		const write = vi.fn<LogBackend['write']>();
		logManager.setBackend({ write });
		const previousQuiet = envOption.quiet;
		envOption.quiet = false;
		const { service, telemetryService } = createService();
		try {
			const reply = createReply();
			const endpoint = resolveApiEndpoint({
				name: 'notes/show',
				meta: {},
				params: { type: 'object' },
				exec: vi.fn().mockRejectedValue(new TypeError('broken endpoint')),
			});
			const request = {
				method: 'POST',
				url: '/api/notes/show',
				body: {
					i: 'native-token',
					password: 'password',
					options: { visible: true },
				},
				query: {},
				headers: {},
				ip: '127.0.0.1',
			};

			await service.handleRequest(endpoint, request as never, reply as never);

			const record = write.mock.calls[0][0] as LogRecord;
			expect(record).toMatchObject({
				eventName: 'api.endpoint.failed',
				attributes: {
					'api.endpoint': 'notes/show',
					'api.params': {
						i: '[REDACTED]',
						password: '[REDACTED]',
						options: { visible: true },
					},
				},
				error: { type: 'TypeError', message: 'broken endpoint' },
			});
			expect(record.attributes?.['error.id']).toEqual(expect.any(String));
			expect(telemetryService.captureMessage.mock.calls[0][1].extra).not.toHaveProperty('ps');
		} finally {
			service.dispose();
			envOption.quiet = previousQuiet;
			logManager.setBackend(new PrettyConsoleBackend({ output: () => undefined }));
		}
	});
});

test('a public POST keeps Ping validation and the tracing path', async () => {
	const { service, telemetryService, authenticateService } = createService();
	try {
		const endpoint = resolveApiEndpoint({ name: 'ping', meta: pingMeta, params: pingParams, exec: new Ping().exec });
		const request = { method: 'POST', url: '/api/ping', body: {}, headers: {}, ip: '127.0.0.1' };
		const reply = createReply();

		expect(service.handleRequest(endpoint, request as never, reply as never)).toBeUndefined();
		expect(reply.send).toHaveBeenLastCalledWith({ pong: expect.any(Number) });
		expect(authenticateService.authenticate).not.toHaveBeenCalled();
		expect(telemetryService.startSpan).not.toHaveBeenCalled();

		await service.handleRequest(endpoint, { ...request, body: [] } as never, reply as never);
		expect(reply.code).toHaveBeenLastCalledWith(400);
		expect(reply.send).toHaveBeenLastCalledWith({ error: expect.objectContaining({ code: 'INVALID_PARAM' }) });

		telemetryService.tracingEnabled = true;
		await service.handleRequest(endpoint, request as never, reply as never);
		expect(telemetryService.startSpan).toHaveBeenCalledWith('API: ping', expect.any(Function));
		expect(reply.send).toHaveBeenLastCalledWith({ pong: expect.any(Number) });
	} finally {
		service.dispose();
	}
});

test('the guest API skips authentication but desktop requests still use protocol validation', async () => {
	const { service, authenticateService } = createService();
	try {
		const reply = createReply();
		const exec = vi.fn().mockResolvedValue({ pong: 1 });
		const endpoint = resolveApiEndpoint({ name: 'ping', meta: { cacheSec: 60 }, params: { type: 'object' }, exec });
		const request = {
			method: 'GET',
			url: '/api/ping',
			query: {},
			headers: { 'x-camp-session-id': 'untrusted' },
			ip: '127.0.0.1',
		};

		await service.handleRequest(endpoint, request as never, reply as never);
		expect(authenticateService.authenticate).not.toHaveBeenCalled();
		expect(exec).toHaveBeenCalledWith({}, null, null, null, request.ip, {});
		expect(reply.header).toHaveBeenCalledWith('Cache-Control', 'public, max-age=60');
		expect(reply.send).toHaveBeenCalledWith({ pong: 1 });

		await service.handleRequest(endpoint, { ...request, url: '/api/client/ping' } as never, reply as never);
		expect(authenticateService.authenticate).toHaveBeenCalledWith(undefined, undefined, true);
	} finally {
		service.dispose();
	}
});
