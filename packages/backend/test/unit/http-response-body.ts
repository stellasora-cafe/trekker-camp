/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import { Gunzip, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import { CaptchaService } from '@/core/CaptchaService.js';
import { discardResponseBody, HttpRequestService } from '@/core/HttpRequestService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { SystemWebhookDeliverProcessorService } from '@/queue/processors/SystemWebhookDeliverProcessorService.js';
import { QueueLoggerService } from '@/queue/QueueLoggerService.js';
import type { Config } from '@/config.js';
import type { SystemWebhooksRepository } from '@/models/_.js';
import type { SystemWebhookDeliverJobData } from '@/queue/types.js';
import type { Job } from 'bullmq';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

describe('HTTP response body lifecycle', () => {
	const payload = { message: 'hello' };
	const gzip = gzipSync(JSON.stringify(payload));
	const largeGzip = gzipSync(Buffer.alloc(4 * 1024 * 1024, 97));
	const config = { url: 'https://local.example', host: 'local.example', userAgent: 'Misskey test' } as Config;
	let service: HttpRequestService;
	let server: Server;
	let url: string;
	let connections: number;
	let closed: Set<string>;

	function handleRequest(req: IncomingMessage, res: ServerResponse) {
		req.resume();
		res.setHeader('Content-Encoding', 'gzip');
		res.setHeader('Content-Type', 'application/json');
		const path = req.url!;
		if (path.startsWith('/stall/') || path === '/api/v1/pow/siteverify') {
			res.statusCode = path === '/api/v1/pow/siteverify' ? 503 : Number(path.split('/').at(-1));
			res.once('close', () => closed.add(path));
			// Leave the response pending after sending gzip data, so reuse would block.
			res.write(largeGzip.subarray(0, -8));
		} else if (path === '/invalid-gzip') {
			res.end('invalid gzip data');
		} else {
			res.statusCode = path === '/not-ok' ? 503 : 200;
			res.end(gzip);
		}
	}

	beforeEach(async () => {
		connections = 0;
		closed = new Set();
		server = createServer(handleRequest);
		server.on('connection', () => connections++);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		service = new HttpRequestService(config);
		service.httpAgent.maxSockets = 1;
	});

	afterEach(async () => {
		service.httpAgent.destroy();
		const stopped = once(server, 'close');
		server.close();
		server.closeAllConnections();
		await stopped;
	});

	async function expectDiscarded(path: string, origin = url) {
		await vi.waitFor(() => expect(closed.has(path)).toBe(true));
		const next = await service.send(origin, { timeout: 1000 });
		expect(await next.json()).toEqual(payload);
		expect(connections).toBe(2);
	}

	test('discardResponseBody closes the Gunzip stream and releases the agent slot', async () => {
		const path = '/stall/200';
		const res = await service.send(url + path);
		const body = res.body as Gunzip;
		expect(body).toBeInstanceOf(Gunzip);
		const done = once(body, 'close');
		discardResponseBody(res);
		await done;
		expect(body.destroyed).toBe(true);
		expect(body.readableEnded).toBe(false);
		await expectDiscarded(path);
	});

	test('discarding a malformed gzip response does not emit an unhandled error', async () => {
		const res = await service.send(url + '/invalid-gzip');
		const body = res.body as Gunzip;
		const done = new Promise<void>(resolve => body.once('close', resolve));
		discardResponseBody(res);
		await done;
		expect(body.destroyed).toBe(true);
		expect(await (await service.send(url)).text()).toBe(JSON.stringify(payload));
	});

	test('system webhooks release the connection on acceptance without waiting for the body', async () => {
		const path = '/stall/202';
		const repository = mockDeep<SystemWebhooksRepository>();
		const processor = new SystemWebhookDeliverProcessorService(config, repository, service, new QueueLoggerService(new LoggerService()));
		const job = { data: { to: url + path, webhookId: 'test', secret: 'test' } } as Job<SystemWebhookDeliverJobData>;
		await expect(processor.process(job)).resolves.toBe('Success');
		expect(repository.update).toHaveBeenCalledWith({ id: 'test' }, expect.objectContaining({ latestStatus: 202 }));
		await expectDiscarded(path);
	});

	test('mCaptcha releases the connection when verification returns a non-200 response', async () => {
		const captcha = new CaptchaService(mockDeep(), service, mockDeep(), new LoggerService());
		await expect(captcha.verifyMcaptcha('secret', 'key', url, 'test')).rejects.toThrow('mcaptcha-failed');
		await expectDiscarded('/api/v1/pow/siteverify');
	});

	test.each([500, 503, 404])('send releases the connection when it throws HTTP %i', async status => {
		const path = `/stall/${status}`;
		await expect(service.send(url + path)).rejects.toMatchObject({ statusCode: status });
		await expectDiscarded(path);
	});

	test('send releases the connection when a validator throws', async () => {
		const path = '/stall/200';
		await expect(service.send(url + path, {}, {
			throwErrorWhenResponseNotOk: true,
			validators: [res => {
				if (res.headers.get('content-type') !== 'text/html') throw new Error('Unexpected content type');
			}],
		})).rejects.toThrow('Unexpected content type');
		await expectDiscarded(path);
	});

	test('callers can read JSON and text and reuse the connection', async () => {
		const json = await service.send(url);
		expect(await json.json()).toEqual(payload);
		const text = await service.send(url);
		expect(await text.text()).toBe(JSON.stringify(payload));
		expect(connections).toBe(1);
	});

	test('callers can read non-2xx bodies after opting out of status errors', async () => {
		const res = await service.send(url + '/not-ok', {}, { throwErrorWhenResponseNotOk: false });
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual(payload);
	});

	test('the deadline stays active after headers while reading a stalled body', async () => {
		const res = await service.send(url + '/stall/200', { timeout: 1000 });
		await expect(res.text()).rejects.toMatchObject({ name: 'AbortError' });
		await expectDiscarded('/stall/200');
	});

	test.each(['consumed', 'discarded', 'status error', 'fetch error'] as const)('clears the request timer when the response is %s', async outcome => {
		const scheduled = vi.spyOn(globalThis, 'setTimeout');
		const cleared = vi.spyOn(globalThis, 'clearTimeout');
		const timeout = 30_123;
		if (outcome === 'fetch error') {
			await expect(service.send('invalid URL', { timeout })).rejects.toThrow();
		} else if (outcome === 'status error') {
			await expect(service.send(url + '/stall/500', { timeout })).rejects.toMatchObject({ statusCode: 500 });
		} else {
			const res = await service.send(url + (outcome === 'discarded' ? '/stall/200' : ''), { timeout });
			const done = once(res.body!, 'close');
			if (outcome === 'discarded') discardResponseBody(res);
			else await res.text();
			await done;
		}

		const timerIndex = scheduled.mock.calls.findIndex(([, ms]) => ms === timeout);
		expect(timerIndex).toBeGreaterThanOrEqual(0);
		expect(cleared).toHaveBeenCalledWith(scheduled.mock.results[timerIndex].value);
	});
});
