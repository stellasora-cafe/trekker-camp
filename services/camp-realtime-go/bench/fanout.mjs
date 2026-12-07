/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { hrtime } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const require = createRequire(new URL('../../../packages/backend/package.json', import.meta.url));
const WebSocket = require('ws');

async function clientWorker() {
	const { count, target, marker, warmup, events } = workerData;
	const sockets = [];
	const samples = new Float64Array(count * events);
	let ready = 0;
	let observed = 0;

	for (let i = 0; i < count; i++) {
		if (i !== 0 && i % 8 === 0) await delay(15);
		const socket = new WebSocket(target, { perMessageDeflate: false });
		sockets.push(socket);
		socket.once('open', () => socket.send('{"type":"ping"}'));
		socket.on('message', data => {
			const now = hrtime.bigint();
			const msg = JSON.parse(data);
			if (msg.type === 'pong' && ++ready === count) parentPort.postMessage('ready');
			if (msg.type !== 'emojiUpdated' || msg.body?.marker !== marker || msg.body.seq < warmup) return;
			samples[observed++] = Number(now - BigInt(msg.body.sent)) / 1e6;
			if (observed === samples.length) parentPort.postMessage(samples, [samples.buffer]);
		});
		socket.once('close', code => {
			if (observed < count * events) throw new Error(`Unexpected WebSocket close (${code})`);
		});
	}
	parentPort.once('message', () => sockets.forEach(socket => socket.terminate()));
}

function rssMB(pid) {
	if (!pid) return null;
	const output = process.platform === 'win32'
		? execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${Number(pid)}).WorkingSet64`], { encoding: 'utf8', windowsHide: true })
		: execFileSync('ps', ['-o', 'rss=', '-p', String(Number(pid))], { encoding: 'utf8' });
	return Number(output.trim()) / (process.platform === 'win32' ? 1048576 : 1024);
}

async function run(redis, config, count, repetition, events, burst, interval) {
	const marker = `${process.pid}:${repetition}:${config.name}:${count}`;
	const warmup = 24;
	const workers = [];
	let timeout;
	try {
		for (let i = 0; i < 8; i++) {
			workers.push(new Worker(new URL(import.meta.url), { workerData: { count: count / 8, target: config.target, marker, warmup, events } }));
		}
		await Promise.race([
			Promise.all(workers.map(worker => once(worker, 'message'))),
			delay(20_000, null, { ref: false }).then(() => { throw new Error('WebSocket readiness timed out'); }),
		]);
		const received = Promise.all(workers.map(worker => once(worker, 'message')));
		const send = async seq => {
			const event = JSON.stringify({ channel: 'broadcast', message: { type: 'emojiUpdated', body: {
				emojis: [], marker, seq, sent: String(hrtime.bigint()), payload: 'x'.repeat(256),
			} } });
			if (await redis.publish(config.channel, event) < 1) throw new Error(`No subscribers on ${config.channel}`);
		};
		for (let seq = 0; seq < warmup; seq++) {
			await send(seq);
			await delay(10);
		}
		const health = config.health
			? await (await fetch(config.health)).json()
			: null;
		if (health && (health.wsClients !== count || !health.redisConnected)) throw new Error(`Unexpected Go health: ${JSON.stringify(health)}`);
		const residentMB = rssMB(config.pid);
		for (let seq = warmup; seq < warmup + events; seq += burst) {
			const writes = [];
			for (let i = seq; i < Math.min(seq + burst, warmup + events); i++) writes.push(send(i));
			await Promise.all(writes);
			await delay(interval);
		}
		const results = await Promise.race([received, new Promise((_, reject) => {
			timeout = setTimeout(() => reject(new Error('Missing fanout samples')), 20_000);
		})]);
		const all = results.flatMap(([samples]) => [...samples]).sort((a, b) => a - b);
		const quantile = p => Number(all[Math.ceil(p * all.length) - 1].toFixed(3));
		return { server: config.name, count, repetition, samples: all.length, p50: quantile(0.5), p95: quantile(0.95), residentMB, goHeapMB: health?.memoryMB, goroutines: health?.goroutines };
	} finally {
		clearTimeout(timeout);
		await Promise.all(workers.map(worker => worker.terminate()));
	}
}

async function main() {
	const Redis = require('ioredis');
	const { BENCH_NODE_WS, BENCH_NODE_CHANNEL, BENCH_NODE_PID, BENCH_GO_WS, BENCH_GO_CHANNEL, BENCH_GO_PID, BENCH_GO_HEALTH } = process.env;
	if (!BENCH_NODE_WS || !BENCH_NODE_CHANNEL || !BENCH_GO_WS || !BENCH_GO_CHANNEL) {
		throw new Error('Set BENCH_NODE_WS, BENCH_NODE_CHANNEL, BENCH_GO_WS and BENCH_GO_CHANNEL');
	}
	const node = { name: 'Node', target: BENCH_NODE_WS, channel: BENCH_NODE_CHANNEL, pid: BENCH_NODE_PID };
	const go = { name: 'Go', target: BENCH_GO_WS, channel: BENCH_GO_CHANNEL, pid: BENCH_GO_PID, health: BENCH_GO_HEALTH };
	const redis = new Redis(process.env.BENCH_REDIS ?? 'redis://127.0.0.1:6379/9');
	const events = Number(process.env.BENCH_EVENTS ?? 240);
	const burst = Number(process.env.BENCH_BURST ?? 4);
	const interval = Number(process.env.BENCH_INTERVAL_MS ?? 50);
	const repeats = Number(process.env.BENCH_REPEATS ?? 2);
	try {
		await redis.ping();
		for (const count of [64, 256, 512]) {
			for (let i = 0; i < repeats; i++) {
				for (const config of i % 2 === 0 ? [node, go] : [go, node]) {
					console.log(JSON.stringify(await run(redis, config, count, i + 1, events, burst, interval)));
					await delay(300);
				}
			}
		}
	} finally {
		redis.disconnect();
	}
}

if (isMainThread) await main();
else await clientWorker();
