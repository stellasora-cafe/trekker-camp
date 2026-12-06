/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { bytes, decodeCbor, encodeCbor, requireValid, toBase64Url, randomBytes } from '@trekker-camp/heartlink-crypto';
import type { Cbor, HybridPair, NodeId } from '@trekker-camp/heartlink-crypto';

export const nodes: readonly NodeId[] = ['vps', 'cf', 'vercel'];
export const operations = ['register', 'replace', 'activate', 'destroy', 'eval', 'confirm', 'status', 'manifest-head'] as const;
export type Operation = typeof operations[number];
export const prefix = '/heartlink-vault/v1/nodes/';
export function route(url: string) {
	const { pathname, search } = new URL(url);
	if (search || !pathname.startsWith(prefix)) return null;
	const [node, ...rest] = pathname.slice(prefix.length).split('/');
	const action = rest.join('/');
	if (!nodes.includes(node as NodeId)) return null;
	if (!['hello', ...operations, ...(node === 'vps' ? [] : ['witness/submit-sth', 'witness/freshness'])].includes(action)) return null;
	return { node: node as NodeId, action };
}

export function tuple(value: Cbor, length: number): readonly Cbor[] {
	requireValid(Array.isArray(value) && value.length === length);
	return value;
}

export function binary(value: Cbor, length?: number) {
	bytes(value, length);
	return value;
}

export function name(value: Cbor): string {
	requireValid(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value));
	return value;
}

export function integer(value: Cbor): number {
	requireValid(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
	return value;
}

export function pair(value: Cbor): HybridPair {
	const [ed, pq] = tuple(value, 2);
	return [binary(ed), binary(pq)];
}

export function id() {
	return toBase64Url(randomBytes(16));
}

export function reply(value: Cbor, status = 200) {
	return new Response(encodeCbor(value), { status, headers: { 'content-type': 'application/cbor', 'cache-control': 'no-store' } });
}

export const vaultDecodeLimits = { maxDepth: 32, maxItems: 8192, maxContainerLength: 1024 };
export class BodyLimitExceeded extends Error {}

export async function readBodyBytes(message: Request | Response, limit = 1024 * 1024) {
	const reader = message.body?.getReader();
	requireValid(reader);
	let data = new Uint8Array(0);
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		const next = size + value.length;
		if (next > limit) {
			void reader.cancel().catch(() => {});
			throw new BodyLimitExceeded();
		}
		if (next > data.length) {
			const buffer = new Uint8Array(Math.min(limit, Math.max(next, data.length * 2)));
			buffer.set(data);
			data = buffer;
		}
		data.set(value, size);
		size = next;
	}
	return data.subarray(0, size);
}

export async function readBody(message: Request | Response, limit?: number) {
	return decodeCbor(await readBodyBytes(message, limit), vaultDecodeLimits);
}

export interface NodeConfig {
	origin: string;
	nodeId: NodeId;
	providerId: string;
	profileId: string;
	nodeSecret: HybridPair;
	nodeKeys: Record<NodeId, HybridPair>;
	ticketKey: HybridPair;
	// Return only currently authorized keys from this node's trusted account directory.
	authorizedKey(userId: string, role: 'management' | 'full-device', keyId: string): Promise<HybridPair | null>;
	maxAttempts?: number;
	now?: () => number;
}
