/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { open, seal } from './aead.js';
import { bytes, constantTimeEqual, decodeCbor, encodeCbor, requireValid } from './cbor.js';
import { domainEncode, hkdfSha256, randomBytes, sha384 } from './domain.js';
import type { Sealed } from './aead.js';
import type { Cbor } from './cbor.js';

export const CHUNK_SIZE = 256 * 1024;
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

function streamState(origin: string, cap: FileCapability, kind: StreamKind, total: number) {
	validateCapability(cap);
	requireValid(kind === 'original' || kind === 'thumbnail');
	const [id, fk, salt] = cap;
	const count = partCount(total);
	const plain = sha384.create().update(domainEncode(origin, 'file-hash', [id, kind, salt, total]));
	const cipher = sha384.create();
	return {
		plain, cipher, count,
		part(index: number) {
			const key = hkdfSha256(fk, origin, 'file-part', [id, kind, index]);
			const ctx = [id, kind, index, count, total, index === count - 1];
			return { key, ctx, length: Math.min(CHUNK_SIZE, total - index * CHUNK_SIZE) };
		},
		frame(encoded: Uint8Array) {
			const prefix = new Uint8Array(4);
			new DataView(prefix.buffer).setUint32(0, encoded.length);
			cipher.update(prefix).update(encoded);
		},
	};
}

export async function encryptAttachment(origin: string, cap: FileCapability, kind: StreamKind, total: number, source: Source, write: Write) {
	const state = streamState(origin, cap, kind, total);
	let index = 0;
	let used = 0;
	let received = 0;
	const buffer = new Uint8Array(Math.min(total, CHUNK_SIZE));

	async function flush() {
		const { key, ctx, length } = state.part(index++);
		try {
			requireValid(used === length);
			const frame = encodeCbor(await seal(key, origin, ctx, buffer.subarray(0, used)));
			state.frame(frame);
			await write(frame);
			used = 0;
		} finally {
			key.fill(0);
		}
	}

	try {
		for await (const data of source) {
			bytes(data);
			received += data.length;
			requireValid(received <= total);
			state.plain.update(data);
			let offset = 0;
			while (offset < data.length) {
				const size = Math.min(buffer.length - used, data.length - offset);
				buffer.set(data.subarray(offset, offset + size), used);
				used += size;
				offset += size;
				if (used === buffer.length) await flush();
			}
		}
		requireValid(received === total);
		if (used || total === 0) await flush();
		const manifest: Manifest = [cap[0], kind, total, index, state.cipher.digest()];
		return { manifest, fileHash: state.plain.digest() };
	} finally {
		buffer.fill(0);
	}
}

// Staging lets callers stream to temporary storage and publish only after whole-file verification.
export interface AttachmentSink {
	stage: Write;
	commit: () => void | Promise<void>;
	abort: () => void | Promise<void>;
}

export async function decryptAttachment(origin: string, cap: FileCapability, manifest: Manifest, fileHash: Uint8Array, frames: Source, sink: AttachmentSink) {
	try {
		validateManifest(manifest);
		const [id, kind, total, count, cipherHash] = manifest;
		const state = streamState(origin, cap, kind, total);
		requireValid(constantTimeEqual(id, cap[0]));
		let index = 0;
		for await (const frame of frames) {
			requireValid(index < count);
			const { key, ctx, length } = state.part(index++);
			let clear: Uint8Array;
			try {
				requireValid(frame.length <= length + 128);
				state.frame(frame);
				clear = await open(key, origin, ctx, decodeCbor(frame) as Sealed);
			} finally {
				key.fill(0);
			}
			requireValid(clear.length === length);
			state.plain.update(clear);
			await sink.stage(clear);
		}
		requireValid(index === count && constantTimeEqual(cipherHash, state.cipher.digest()) && constantTimeEqual(fileHash, state.plain.digest()));
		await sink.commit();
	} catch (error) {
		await sink.abort();
		throw error;
	}
}
