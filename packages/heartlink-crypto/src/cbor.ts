/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type Uint = number | bigint;
export type Cbor = Uint | Uint8Array | string | boolean | null | readonly Cbor[] | ReadonlyMap<Cbor, Cbor>;

export function requireValid(condition: unknown, message = 'Invalid protocol value'): asserts condition {
	if (!condition) throw new Error(message);
}

export function bytes(value: unknown, length?: number): asserts value is Uint8Array {
	requireValid(value instanceof Uint8Array && (length === undefined || value.length === length));
}

export function uint(value: unknown, max = 0xffffffffffffffffn): asserts value is Uint {
	requireValid(typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value)));
	requireValid(value >= 0 && BigInt(value) <= max);
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	return concatParts(parts);
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return a.length - b.length;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function prefix(type: number, argument: Uint): Uint8Array {
	uint(argument);
	let value = BigInt(argument);
	if (value < 24n) return Uint8Array.of(type * 32 + Number(value));
	const index = value <= 255n ? 0 : value <= 65535n ? 1 : value <= 0xffffffffn ? 2 : 3;
	const out = new Uint8Array(1 + (2 ** index));
	out[0] = type * 32 + 24 + index;
	for (let i = out.length - 1; i > 0; i--) {
		out[i] = Number(value & 255n);
		value >>= 8n;
	}
	return out;
}

export function encodeCbor(input: Cbor): Uint8Array<ArrayBuffer> {
	const parts: Uint8Array[] = [];

	function append(value: Cbor, depth: number): void {
		requireValid(depth <= 128);
		if (value === null || typeof value === 'boolean') {
			parts.push(Uint8Array.of(value === null ? 246 : value ? 245 : 244));
		} else if (typeof value === 'number' || typeof value === 'bigint') {
			parts.push(prefix(0, value));
		} else if (typeof value === 'string') {
			const data = encoder.encode(value);
			requireValid(decoder.decode(data) === value, 'Invalid Unicode string');
			parts.push(prefix(3, data.length), data);
		} else if (value instanceof Uint8Array) {
			parts.push(prefix(2, value.length), value);
		} else if (Array.isArray(value)) {
			parts.push(prefix(4, value.length));
			for (const item of value) append(item, depth + 1);
		} else {
			requireValid(value instanceof Map);
			const entries = Array.from(value, ([key, item]) => {
				const start = parts.length;
				append(key, depth + 1);
				return { key: concatParts(parts.splice(start)), item };
			}).sort((a, b) => compareBytes(a.key, b.key));
			parts.push(prefix(5, entries.length));
			for (const [i, entry] of entries.entries()) {
				requireValid(i === 0 || compareBytes(entries[i - 1].key, entry.key) < 0);
				parts.push(entry.key);
				append(entry.item, depth + 1);
			}
		}
	}

	append(input, 0);
	return concatParts(parts);
}

function concatParts(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const result = new Uint8Array(parts.reduce((total, p) => total + p.length, 0));
	let pos = 0;
	for (const p of parts) {
		result.set(p, pos);
		pos += p.length;
	}
	return result;
}

export interface DecodeCborOptions {
	maxDepth?: number;
	maxItems?: number;
	maxContainerLength?: number;
}

export function decodeCbor(data: Uint8Array, { maxDepth = 128, maxItems = 16384, maxContainerLength = 16384 }: DecodeCborOptions = {}): Cbor {
	let remaining = maxItems;
	bytes(data);
	let pos = 0;

	function read(depth: number): Cbor {
		requireValid(depth <= maxDepth && pos < data.length && remaining-- > 0);
		const initial = data[pos++];
		const type = initial >> 5;
		const arg = initial & 31;
		if (initial === 244 || initial === 245) return initial === 245;
		if (initial === 246) return null;
		requireValid([0, 2, 3, 4, 5].includes(type) && arg < 28);
		let value = BigInt(arg);
		if (arg >= 24) {
			const count = 2 ** (arg - 24);
			requireValid(pos + count <= data.length);
			value = 0n;
			for (let i = 0; i < count; i++) value = (value << 8n) | BigInt(data[pos++]);
			requireValid(value >= [24n, 256n, 65536n, 0x100000000n][arg - 24]);
		}
		if (type === 0) return value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
		requireValid(value <= data.length - pos);
		const length = Number(value);
		if (type === 2 || type === 3) {
			pos += length;
			const span = data.subarray(pos - length, pos);
			return type === 2 ? Uint8Array.from(span) : decoder.decode(span);
		}
		requireValid(length <= maxContainerLength && length * (type === 4 ? 1 : 2) <= remaining);
		if (type === 4) {
			const items: Cbor[] = [];
			for (let i = 0; i < length; i++) items.push(read(depth + 1));
			return items;
		}
		const map = new Map<Cbor, Cbor>();
		let previous: Uint8Array | undefined;
		for (let i = 0; i < length; i++) {
			const start = pos;
			const key = read(depth + 1);
			const encoded = data.subarray(start, pos);
			requireValid(!previous || compareBytes(previous, encoded) < 0);
			previous = encoded;
			map.set(key, read(depth + 1));
		}
		return map;
	}

	const result = read(0);
	requireValid(pos === data.length);
	return result;
}

export function toBase64Url(input: Uint8Array): string {
	let binary = '';
	for (const byte of input) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64Url(input: string): Uint8Array {
	requireValid(/^[A-Za-z0-9_-]*$/.test(input));
	const binary = atob(input.replaceAll('-', '+').replaceAll('_', '/'));
	const out = Uint8Array.from(binary, c => c.charCodeAt(0));
	requireValid(toBase64Url(out) === input);
	return out;
}

export function sameCbor(a: Cbor, b: Cbor): boolean {
	return constantTimeEqual(encodeCbor(a), encodeCbor(b));
}
