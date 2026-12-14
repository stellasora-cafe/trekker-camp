/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { errorCode } from './transport.js';
import type { Args, Method, Result, RuntimePins } from './operations.js';
import type { ApiTransport, HeartlinkErrorCode } from './transport.js';

export type Priority = 'visible' | 'normal' | 'background';
export interface RpcOptions { priority?: Priority; signal?: AbortSignal; transfer?: Transferable[] }
export type Ready = Result<'localState'>;
export type Job = { [K in Method]: { method: K; args: Args<K> } }[Method] | { method: 'open'; args: [string, string, RuntimePins] };
export type WorkerRequest = { id: number; job: Job; port: MessagePort; priority: Priority } | { cancel: number };
export type WorkerEvent = { type: 'result'; value: unknown } | { type: 'error'; code: HeartlinkErrorCode; detail?: string } |
	{ type: 'api'; id: number; endpoint: string; data: Record<string, unknown> };
export type ApiReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; code: HeartlinkErrorCode };

function toBase64(buffer: ArrayBuffer) {
	const bytes = new Uint8Array(buffer);
	let raw = '';
	for (let offset = 0; offset < bytes.length; offset += 8192) raw += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
	return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export class HeartlinkWorkerClient {
	private readonly worker = new Worker(new URL('../../workers/heartlink.worker.ts', import.meta.url), { type: 'module' });
	private nextId = 0;
	private active = new Set<AbortController>();
	private stopped = false;

	constructor(private api: ApiTransport, onFailure: () => void) {
		this.worker.onerror = this.worker.onmessageerror = () => {
			if (this.stopped) return;
			this.terminate('WORKER_FAILED');
			onFailure();
		};
	}

	open(origin: string, userId: string, pins: RuntimePins) {
		return this.request<Ready>({ method: 'open', args: [origin, userId, pins] });
	}

	call<K extends Method>(method: K, args: Args<K>, options?: RpcOptions) {
		return this.request<Result<K>>({ method, args } as Job, options);
	}

	private request<T>(job: Job, { priority = 'normal', signal, transfer = [] }: RpcOptions = {}) {
		if (this.stopped) return Promise.reject<T>(new Error('ACCOUNT_LOCKED'));
		if (signal?.aborted) return Promise.reject<T>(new Error('ABORTED'));
		const id = ++this.nextId;
		const controller = new AbortController();
		this.active.add(controller);
		const { port1, port2 } = new MessageChannel();
		const abort = () => controller.abort(new Error('ABORTED'));
		signal?.addEventListener('abort', abort, { once: true });
		return new Promise<T>((resolve, reject) => {
			controller.signal.addEventListener('abort', () => {
				if (!this.stopped) this.worker.postMessage({ cancel: id });
				reject(controller.signal.reason);
			}, { once: true });
			port1.onmessageerror = () => reject(new Error('WORKER_FAILED'));
			port1.onmessage = async ({ data }: MessageEvent<WorkerEvent>) => {
				if (data.type === 'result') return resolve(data.value as T);
				if (data.type === 'error') return reject(new Error(data.detail ?? data.code));
				const params = data.data;
				try {
					if (data.endpoint === 'heartlink/files/put-part' && params.ciphertext instanceof ArrayBuffer) params.ciphertext = toBase64(params.ciphertext);
					const signal = data.endpoint.startsWith('heartlink/files/') ? controller.signal :
						AbortSignal.any([controller.signal, AbortSignal.timeout(data.endpoint === 'heartlink/vault/ticket' ? 8000 : 25000)]);
					const value = await this.api(data.endpoint, params, signal);
					const transfers: Transferable[] = [];
					if (data.endpoint === 'heartlink/files/get' && value && typeof value === 'object' && 'ciphertext' in value && typeof value.ciphertext === 'string') {
						const raw = atob(value.ciphertext.replaceAll('-', '+').replaceAll('_', '/'));
						const buffer = Uint8Array.from(raw, c => c.charCodeAt(0)).buffer;
						value.ciphertext = buffer;
						transfers.push(buffer);
					}
					port1.postMessage({ id: data.id, ok: true, value } satisfies ApiReply, transfers);
				} catch (err) {
					const code = err instanceof DOMException && err.name === 'TimeoutError' && data.endpoint !== 'heartlink/vault/ticket'
						? 'NETWORK_ERROR' : errorCode(err, 'NETWORK_ERROR');
					port1.postMessage({ id: data.id, ok: false, code } satisfies ApiReply);
				}
			};
			this.worker.postMessage({ id, job, priority, port: port2 } satisfies WorkerRequest, [port2, ...transfer]);
		}).finally(() => {
			this.active.delete(controller);
			signal?.removeEventListener('abort', abort);
			port1.close();
		});
	}

	terminate(code: HeartlinkErrorCode = 'ACCOUNT_LOCKED') {
		this.stopped = true;
		this.worker.terminate();
		for (const controller of this.active) controller.abort(new Error(code));
	}
}
