/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { ApiCallService, resolveApiEndpoint } from '@/server/api/ApiCallService.js';
import Ping, { meta as pingMeta, paramDef as pingParams } from '@/server/api/endpoints/ping.js';
import Logger from '@/logger.js';
import { envOption } from '@/env.js';
import { logManager } from '@/logging/logging-runtime.js';
import { PrettyConsoleBackend } from '@/logging/PrettyConsoleBackend.js';
import type { LogBackend } from '@/logging/LogBackend.js';
import type { LogRecord } from '@/logging/types.js';
import type { MiLocalUser } from '@/models/User.js';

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

test('an invalid token completes the request before entering the public fast path', async () => {
	const { service, authenticateService } = createService();
	const app = Fastify();
	const endpoint = resolveApiEndpoint({ name: 'ping', meta: pingMeta, params: pingParams, exec: new Ping().exec });
	app.post<{ Body: Record<string, unknown>; Querystring: Record<string, unknown> }>('/api/ping',
		(request, reply) => service.handleRequest(endpoint, request, reply));
	try {
		const response = await app.inject({ method: 'POST', url: '/api/ping', payload: { i: 123 } });
		expect(response.statusCode).toBe(400);
		expect(authenticateService.authenticate).not.toHaveBeenCalled();
	} finally {
		await app.close();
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

describe('ApiCallService IP logging', () => {
	const values = vi.fn();
	let service: ApiCallService;
	let histories: Map<string, Set<string>>;

	function logIp(userId: string, ip: string) {
		service['logIp']({ ip } as FastifyRequest, { id: userId } as MiLocalUser);
	}

	function insertedIps() {
		return values.mock.calls.map(([value]) => `${value.userId}/${value.ip}`);
	}

	beforeEach(() => {
		values.mockReset();
		histories = new Map();
		const queryBuilder = {
			insert: () => queryBuilder,
			values: (value: unknown) => {
				values(value);
				return queryBuilder;
			},
			orIgnore: () => queryBuilder,
			execute: () => Promise.resolve(),
		};
		service = Object.assign(Object.create(ApiCallService.prototype) as ApiCallService, {
			meta: { enableIpLogging: true },
			userIpHistories: histories,
			userIpsRepository: { createQueryBuilder: () => queryBuilder },
		});
	});

	test('records each IP of a user only once while it is remembered', () => {
		logIp('alice', '192.0.2.1');
		logIp('alice', '192.0.2.1');
		logIp('alice', '192.0.2.2');

		expect(insertedIps()).toEqual(['alice/192.0.2.1', 'alice/192.0.2.2']);
	});

	test('does nothing when IP logging is disabled', () => {
		Object.assign(service, { meta: { enableIpLogging: false } });

		logIp('alice', '192.0.2.1');

		expect(values).not.toHaveBeenCalled();
		expect(histories.size).toBe(0);
	});

	test('remembers at most 32 IPs per user, forgetting the oldest first', () => {
		for (let i = 0; i < 33; i++) logIp('alice', `192.0.2.${i}`);

		expect(histories.get('alice')!.size).toBe(32);
		expect(histories.get('alice')!.has('192.0.2.0')).toBe(false);

		// 忘れたIPは再度INSERTされる (ユニーク制約とorIgnoreにより記録内容は変わらない)
		logIp('alice', '192.0.2.0');
		expect(insertedIps().filter(x => x === 'alice/192.0.2.0')).toHaveLength(2);
	});

	test('remembers at most 10000 users, forgetting the oldest first', () => {
		for (let i = 0; i < 10_001; i++) logIp(`user-${i}`, '192.0.2.1');

		expect(histories.size).toBe(10_000);
		expect(histories.has('user-0')).toBe(false);
		expect(histories.has('user-10000')).toBe(true);
	});
});

describe('ApiCallService multipart requests', () => {
	const BOUNDARY = 'boundary';

	type Part = { name: string; value: string; filename?: string };

	function createBody(parts: Part[], end = true): Buffer {
		const chunks = parts.map(({ name, value, filename }) => filename != null
			? `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${value}\r\n`
			: `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
		if (end) chunks.push(`--${BOUNDARY}--\r\n`);
		return Buffer.from(chunks.join(''));
	}

	const file: Part = { name: 'file', value: 'x', filename: 'a.bin' };

	// ファイルの終わりを確定させるため、次のパートの値の手前までを先に送り、残りを遅らせる
	function splitAfterFile(before: Part[], after: Part[]): [Buffer, Buffer] {
		const body = createBody([...before, file, ...after]).toString();
		const index = body.indexOf('\r\n\r\n', body.indexOf(`name="${after[0].name}"`)) + 4;
		return [Buffer.from(body.slice(0, index)), Buffer.from(body.slice(index))];
	}

	let service: ApiCallService;
	let call: ReturnType<typeof vi.fn>;
	let app: FastifyInstance;

	beforeEach(async () => {
		service = createService().service;
		call = vi.fn(async () => ({ ok: true }));
		Object.defineProperty(service, 'call', { value: call });

		app = Fastify();
		await app.register(multipart, {
			limits: { fileSize: 1024, files: 1, fields: 3, fieldSize: 8, parts: 4 },
		});
		app.post('/upload', async (request, reply) => {
			await service.handleMultipartRequest({ name: 'drive/files/create', meta: {}, params: {}, exec: vi.fn() } as never, request as never, reply);
			return reply;
		});
	});

	afterEach(async () => {
		await app.close();
		service.dispose();
	});

	async function post(body: Buffer, delayedBody?: Buffer) {
		const payload = new PassThrough();
		payload.write(body);
		if (delayedBody == null) {
			payload.end();
		} else {
			setTimeout(() => payload.end(delayedBody), 50);
		}
		return await app.inject({
			method: 'POST',
			url: '/upload',
			headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
			payload,
		});
	}

	test('fields sent after the file are passed to the endpoint', async () => {
		const res = await post(...splitAfterFile([{ name: 'i', value: 'token' }], [{ name: 'name', value: 'a.png' }, { name: 'comment', value: 'hello' }]));

		expect(res.statusCode).toBe(200);
		expect(call).toHaveBeenCalledOnce();
		expect(call.mock.calls[0][3]).toEqual({ i: 'token', name: 'a.png', comment: 'hello' });
	});

	test.each([
		['before', createBody([{ name: 'comment', value: 'x'.repeat(9) }, file]), undefined],
		['after', ...splitAfterFile([], [{ name: 'comment', value: 'x'.repeat(9) }])],
	])('too long field %s the file', async (_, body, delayedBody) => {
		const res = await post(body, delayedBody);

		expect(res.statusCode).toBe(413);
		expect(call).not.toHaveBeenCalled();
	});

	test.each([
		['before', [...Array.from({ length: 4 }, (_, i) => ({ name: `f${i}`, value: 'x' })), file]],
		['after', [file, ...Array.from({ length: 4 }, (_, i) => ({ name: `f${i}`, value: 'x' }))]],
	])('too many fields %s the file', async (_, parts) => {
		const res = await post(createBody(parts));

		expect(res.statusCode).toBe(413);
		expect(call).not.toHaveBeenCalled();
	});

	test('too many files', async () => {
		const res = await post(createBody([file, { ...file, name: 'file2' }]));

		expect(res.statusCode).toBe(413);
		expect(call).not.toHaveBeenCalled();
	});

	test.each([
		['no file', createBody([{ name: 'i', value: 'token' }])],
		['unterminated body', createBody([file, { name: 'name', value: 'a' }], false)],
	])('malformed request: %s', async (_, body) => {
		const res = await post(body);

		expect(res.statusCode).toBe(400);
		expect(call).not.toHaveBeenCalled();
	});
});
