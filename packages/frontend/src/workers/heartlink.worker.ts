/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { initHeartlinkWasm } from '@trekker-camp/heartlink-crypto';
import { openSession, operations } from '../utility/heartlink/operations.js';
import { errorCode } from '../utility/heartlink/transport.js';
import type { WorkerSession } from '../utility/heartlink/operations.js';
import type { ApiTransport } from '../utility/heartlink/transport.js';
import type { ApiReply, WorkerEvent, WorkerRequest } from '../utility/heartlink/worker-client.js';

const wasmAssets = import.meta.glob<string>('../../../heartlink-crypto/built/heartlink_crypto_wasm.wasm', {
	eager: true, import: 'default', query: '?url&no-inline',
});
const wasmUrl = wasmAssets['../../../heartlink-crypto/built/heartlink_crypto_wasm.wasm'];
if (wasmUrl) void initHeartlinkWasm(wasmUrl);

type Request = Extract<WorkerRequest, { job: unknown }>;
interface Pending { request: Request; controller: AbortController }
const jobs = new Map<number, Pending>();
const queue: Pending[] = [];
const rank = { visible: 0, normal: 1, background: 2 };
let session: WorkerSession | undefined;
let running = 0;
let scheduled = false;

function relay(port: MessagePort, signal: AbortSignal): ApiTransport {
	let seq = 0;
	return <T>(endpoint: string, data: Record<string, unknown>) => {
		signal.throwIfAborted();
		const id = ++seq;
		return new Promise<T>((resolve, reject) => {
			function cleanup() {
				port.removeEventListener('message', reply);
				signal.removeEventListener('abort', abort);
			}

			function abort() {
				cleanup();
				reject(new Error('ABORTED'));
			}

			function reply(event: MessageEvent<ApiReply>) {
				if (event.data.id !== id) return;
				cleanup();
				if (event.data.ok) resolve(event.data.value as T);
				else reject(new Error(event.data.code));
			}

			port.addEventListener('message', reply);
			port.start();
			signal.addEventListener('abort', abort, { once: true });
			port.postMessage({ type: 'api', id, endpoint, data } satisfies WorkerEvent, data.ciphertext instanceof ArrayBuffer ? [data.ciphertext] : []);
		});
	};
}

async function run({ request, controller }: Pending) {
	const { job, port } = request;
	try {
		controller.signal.throwIfAborted();
		let value: unknown;
		if (job.method === 'open') {
			if (session || job.args[0] !== self.location.origin) throw new Error('ACCOUNT_LOCKED');
			session = await openSession(...job.args);
			const hasPendingOnboarding = Boolean(await session.store.loadSecret('onboarding'));
			value = { storageMode: session.store.storageMode, hasIdentity: Boolean(await session.store.loadSecret('active-device')) && !hasPendingOnboarding, hasPendingOnboarding };
		} else {
			if (!session) throw new Error('ACCOUNT_LOCKED');
			const methods = operations(session, relay(port, controller.signal), controller.signal);
			// The discriminated Job union pairs each method with its argument tuple.
			value = await (methods[job.method] as (...args: never[]) => unknown)(...job.args as never[]);
		}
		controller.signal.throwIfAborted();
		port.postMessage({ type: 'result', value } satisfies WorkerEvent);
	} catch (error) {
		const code = errorCode(error, 'VERIFICATION_FAILED');
		const detail = code === 'PIN_WRONG' && error instanceof Error && error.message.startsWith('PIN_WRONG:') ? error.message : undefined;
		port.postMessage({ type: 'error', code, ...(detail ? { detail } : {}) } satisfies WorkerEvent);
	} finally {
		port.close();
		jobs.delete(request.id);
		running--;
		schedule();
	}
}

function schedule() {
	if (scheduled) return;
	scheduled = true;
	self.setTimeout(() => {
		scheduled = false;
		queue.sort((a, b) => rank[a.request.priority] - rank[b.request.priority]);
		// One lane stays available for viewport reads while a backfill or upload awaits I/O.
		while (queue.length && (running === 0 || (running < 2 && queue[0].request.priority === 'visible'))) {
			running++;
			void run(queue.shift()!);
		}
	}, 0);
}

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
	if ('cancel' in data) {
		jobs.get(data.cancel)?.controller.abort();
		return;
	}
	if (jobs.size >= 128) {
		data.port.postMessage({ type: 'error', code: 'QUEUE_FULL' } satisfies WorkerEvent);
		data.port.close();
		return;
	}
	const job = { request: data, controller: new AbortController() };
	jobs.set(data.id, job);
	queue.push(job);
	schedule();
};
