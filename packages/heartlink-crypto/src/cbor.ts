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

const maxUint = 0xffffffffffffffffn;

export function uint(value: unknown, max = maxUint): asserts value is Uint {
	requireValid(typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value)));
	requireValid(value >= 0 && ((typeof value === 'number' && max === maxUint) || value <= max));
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
const loneSurrogate = /[\uD800-\uDFFF]/u;
const minimumArgument = [24, 256, 65536, 0x100000000];

function prefix(type: number, argument: Uint): Uint8Array {
	const major = type << 5;
	if (argument <= 0xffffffff) {
		const value = Number(argument);
		if (value < 24) return Uint8Array.of(major | value);
		if (value < 256) return Uint8Array.of(major | 24, value);
		if (value < 65536) return Uint8Array.of(major | 25, value >>> 8, value);
		return Uint8Array.of(major | 26, value >>> 24, value >>> 16, value >>> 8, value);
	}
	const out = new Uint8Array(9);
	out[0] = major | 27;
	new DataView(out.buffer).setBigUint64(1, BigInt(argument));
	return out;
}

export function encodeCbor(input: Cbor): Uint8Array<ArrayBuffer> {
	const parts: Uint8Array[] = [];

	function append(value: Cbor, depth: number): void {
		requireValid(depth <= 128);
		if (value === null || typeof value === 'boolean') {
			parts.push(Uint8Array.of(value === null ? 246 : value ? 245 : 244));
		} else if (typeof value === 'number' || typeof value === 'bigint') {
			uint(value);
			parts.push(prefix(0, value));
		} else if (typeof value === 'string') {
			requireValid(!loneSurrogate.test(value), 'Invalid Unicode string');
			const data = encoder.encode(value);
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
	let view: DataView | undefined;

	function read(depth: number): Cbor {
		requireValid(depth <= maxDepth && pos < data.length && remaining-- > 0);
		const initial = data[pos++];
		const type = initial >> 5;
		const arg = initial & 31;
		if (initial === 244 || initial === 245) return initial === 245;
		if (initial === 246) return null;
		requireValid((type === 0 || (type >= 2 && type <= 5)) && arg < 28);
		let value: Uint = arg;
		if (arg >= 24) {
			const width = arg - 24;
			const count = 1 << width;
			requireValid(pos + count <= data.length);
			if (width === 3) {
				view ??= new DataView(data.buffer, data.byteOffset, data.byteLength);
				value = view.getBigUint64(pos);
			} else {
				value = 0;
				for (let i = 0; i < count; i++) value = value * 256 + data[pos + i];
			}
			pos += count;
			requireValid(value >= minimumArgument[width]);
		}
		if (type === 0) return value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
		requireValid(value <= data.length - pos);
		const length = Number(value);
		if (type === 2 || type === 3) {
			pos += length;
			const span = data.subarray(pos - length, pos);
			return type === 2 ? new Uint8Array(span) : decoder.decode(span);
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
	const native = (Uint8Array.prototype as Uint8Array & {
		toBase64?: (options: { alphabet: 'base64url'; omitPadding: true }) => string;
	}).toBase64;
	if (native) return native.call(input, { alphabet: 'base64url', omitPadding: true });
	let binary = '';
	for (const byte of input) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64Url(input: string): Uint8Array {
	requireValid(typeof input === 'string' && !/[^A-Za-z0-9_-]/.test(input));
	const native = (Uint8Array as typeof Uint8Array & {
		fromBase64?: (input: string, options: { alphabet: 'base64url'; lastChunkHandling: 'strict' }) => Uint8Array;
	}).fromBase64;
	const remainder = input.length % 4;
	requireValid(remainder !== 1);
	if (native) return native(input + (remainder === 0 ? '' : '='.repeat(4 - remainder)), { alphabet: 'base64url', lastChunkHandling: 'strict' });
	const binary = atob(input.replaceAll('-', '+').replaceAll('_', '/'));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	requireValid(toBase64Url(out) === input);
	return out;
}

export function sameCbor(a: Cbor, b: Cbor): boolean {
	return constantTimeEqual(encodeCbor(a), encodeCbor(b));
}
