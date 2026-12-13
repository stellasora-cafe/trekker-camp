/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { open, seal } from './aead.js';
import { bytes, constantTimeEqual, decodeCbor, encodeCbor, requireValid } from './cbor.js';
import { domainEncode, hkdfSha256, randomBytes, sha384 } from './domain.js';
import { wasmSha384 } from './wasm.js';
import type { Sealed } from './aead.js';
import type { Cbor } from './cbor.js';

export const CHUNK_SIZE = 256 * 1024;
const NATIVE_DIGEST_LIMIT = 4 * CHUNK_SIZE;
const FRAME_OVERHEAD_LIMIT = 128;
export type StreamKind = 'original' | 'thumbnail';
export type Manifest = readonly [Uint8Array, StreamKind, number, number, Uint8Array];
export type FileCapability = readonly [Uint8Array, Uint8Array, Uint8Array];
export type AttachmentDescriptor = readonly [Manifest, Uint8Array, Cbor];
type Source = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
type Write = (frame: Uint8Array) => void | Promise<void>;

export function generateFileCapability(): FileCapability {
	return [randomBytes(16), randomBytes(32), randomBytes(32)];
}

function partCount(total: number) {
	requireValid(Number.isSafeInteger(total) && total >= 0);
	const count = Math.max(1, Math.ceil(total / CHUNK_SIZE));
	requireValid(count <= 0xffffffff);
	return count;
}

export function validateCapability(cap: FileCapability) {
	requireValid(Array.isArray(cap) && cap.length === 3);
	bytes(cap[0], 16);
	bytes(cap[1], 32);
	bytes(cap[2], 32);
}

export function validateManifest(m: Manifest) {
	requireValid(Array.isArray(m) && m.length === 5 && (m[1] === 'original' || m[1] === 'thumbnail'));
	bytes(m[0], 16);
	requireValid(m[3] === partCount(m[2]));
	bytes(m[4], 48);
}

function attachmentDigest(capacity: number, native: boolean, initial?: Uint8Array) {
	if (!native) {
		const accelerated = wasmSha384();
		if (accelerated) {
			try {
				if (initial) accelerated.update(initial);
				return accelerated;
			} catch {
				accelerated.destroy();
			}
		}
		const hash = sha384.create();
		if (initial) hash.update(initial);
		return {
			update(data: Uint8Array) {
				hash.update(data);
				return undefined;
			},
			digest: () => hash.digest(),
			destroy: () => hash.destroy(),
		};
	}
	// SubtleCrypto needs the full input. Limit buffering to small attachments.
	const buffer = new Uint8Array(capacity + (initial?.length ?? 0));
	let used = 0;
	if (initial) {
		buffer.set(initial);
		used = initial.length;
	}
	return {
		update(data: Uint8Array) {
			const start = used;
			buffer.set(data, used);
			used += data.length;
			return buffer.subarray(start, used);
		},
		async digest() {
			return new Uint8Array(await crypto.subtle.digest('SHA-384', buffer.subarray(0, used)));
		},
		destroy() { buffer.fill(0); },
	};
}

function streamState(origin: string, cap: FileCapability, kind: StreamKind, total: number) {
	validateCapability(cap);
	requireValid(kind === 'original' || kind === 'thumbnail');
	const [id, fk, salt] = cap;
	const count = partCount(total);
	const native = total <= NATIVE_DIGEST_LIMIT;
	const prefix = new Uint8Array(4);
	const prefixView = new DataView(prefix.buffer);
	const plain = attachmentDigest(total, native, domainEncode(origin, 'file-hash', [id, kind, salt, total]));
	let cipher: ReturnType<typeof attachmentDigest>;
	try {
		cipher = attachmentDigest(total + count * (FRAME_OVERHEAD_LIMIT + prefix.length), native);
	} catch (error) {
		plain.destroy();
		throw error;
	}
	return {
		plain, cipher, count,
		destroy() {
			plain.destroy();
			cipher.destroy();
		},
		part(index: number) {
			const key = hkdfSha256(fk, origin, 'file-part', [id, kind, index]);
			const ctx = [id, kind, index, count, total, index === count - 1];
			return { key, ctx, length: Math.min(CHUNK_SIZE, total - index * CHUNK_SIZE) };
		},
		frame(encoded: Uint8Array) {
			prefixView.setUint32(0, encoded.length);
			cipher.update(prefix);
			cipher.update(encoded);
		},
	};
}

export async function encryptAttachment(origin: string, cap: FileCapability, kind: StreamKind, total: number, source: Source, write: Write) {
	const state = streamState(origin, cap, kind, total);
	let index = 0;
	let used = 0;
	let received = 0;
	const bufferLength = Math.min(total, CHUNK_SIZE);
	let buffer: Uint8Array | undefined;

	async function flush(plaintext: Uint8Array) {
		const { key, ctx, length } = state.part(index++);
		try {
			requireValid(plaintext.length === length);
			const frame = encodeCbor(await seal(key, origin, ctx, plaintext));
			state.frame(frame);
			await write(frame);
		} finally {
			key.fill(0);
		}
	}

	try {
		for await (const data of source) {
			bytes(data);
			received += data.length;
			requireValid(received <= total);
			const snapshot = state.plain.update(data);
			const input = snapshot ?? data;
			let offset = 0;
			while (offset < input.length) {
				if (snapshot && used === 0 && input.length - offset >= bufferLength) {
					await flush(snapshot.subarray(offset, offset + bufferLength));
					offset += bufferLength;
					continue;
				}
				buffer ??= new Uint8Array(bufferLength);
				const size = Math.min(bufferLength - used, input.length - offset);
				buffer.set(input.subarray(offset, offset + size), used);
				used += size;
				offset += size;
				if (used === bufferLength) {
					await flush(buffer);
					used = 0;
				}
			}
		}
		requireValid(received === total);
		if (buffer && used) await flush(buffer.subarray(0, used));
		if (total === 0) await flush(new Uint8Array(0));
		const [cipherHash, fileHash] = await Promise.all([state.cipher.digest(), state.plain.digest()]);
		const manifest: Manifest = [cap[0], kind, total, index, cipherHash];
		return { manifest, fileHash };
	} finally {
		buffer?.fill(0);
		state.destroy();
	}
}

// Staging lets callers stream to temporary storage and publish only after whole-file verification.
export interface AttachmentSink {
	stage: Write;
	commit: () => void | Promise<void>;
	abort: () => void | Promise<void>;
}

export async function decryptAttachment(origin: string, cap: FileCapability, manifest: Manifest, fileHash: Uint8Array, frames: Source, sink: AttachmentSink) {
	let state: ReturnType<typeof streamState> | undefined;
	try {
		validateManifest(manifest);
		const [id, kind, total, count, cipherHash] = manifest;
		state = streamState(origin, cap, kind, total);
		requireValid(constantTimeEqual(id, cap[0]));
		let index = 0;
		for await (const frame of frames) {
			requireValid(index < count);
			const { key, ctx, length } = state.part(index++);
			let clear: Uint8Array;
			try {
				requireValid(frame.length <= length + FRAME_OVERHEAD_LIMIT);
				state.frame(frame);
				clear = await open(key, origin, ctx, decodeCbor(frame) as Sealed);
			} finally {
				key.fill(0);
			}
			requireValid(clear.length === length);
			state.plain.update(clear);
			await sink.stage(clear);
		}
		requireValid(index === count);
		bytes(fileHash, 48);
		const expectedCipherHash = new Uint8Array(cipherHash);
		const expectedFileHash = new Uint8Array(fileHash);
		const [actualCipherHash, actualFileHash] = await Promise.all([state.cipher.digest(), state.plain.digest()]);
		requireValid(constantTimeEqual(expectedCipherHash, actualCipherHash) && constantTimeEqual(expectedFileHash, actualFileHash));
		await sink.commit();
	} catch (error) {
		await sink.abort();
		throw error;
	} finally {
		state?.destroy();
	}
}
