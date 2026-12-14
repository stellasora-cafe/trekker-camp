/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { CHUNK_SIZE, decryptAttachment, encodeCbor, encryptAttachment, fromBase64Url, generateFileCapability, hashStructure, requireValid, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { FileCapability, Manifest, StreamKind } from '@trekker-camp/heartlink-crypto';
import type { ApiTransport } from './transport.js';

export interface EncryptedStream {
	capability: FileCapability;
	manifest: Manifest;
	fileHash: Uint8Array;
}

// A DC-only BlurHash encodes the linear-light average color of the local thumbnail.
function placeholder(rgba: Uint8ClampedArray) {
	const rgb = [0, 0, 0];
	for (let i = 0; i < rgba.length; i += 4) {
		for (let c = 0; c < 3; c++) {
			const x = rgba[i + c] / 255;
			rgb[c] += (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4) * rgba[i + 3] / 255;
		}
	}
	const color = rgb.reduce((n, sum) => {
		const avg = sum * 4 / rgba.length;
		return n * 256 + Math.round(255 * (avg <= 0.0031308 ? avg * 12.92 : 1.055 * avg ** (1 / 2.4) - 0.055));
	}, 0);
	const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
	return '00' + [3, 2, 1, 0].map(i => alphabet[Math.floor(color / 83 ** i) % 83]).join('');
}

async function thumbnail(blob: Blob) {
	if (!blob.type.startsWith('image/') || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return null;
	let bitmap: ImageBitmap | undefined;
	try {
		bitmap = await createImageBitmap(blob);
		const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
		const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
		const context = canvas.getContext('2d');
		if (!context) return null;
		context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		return { blob: await canvas.convertToBlob({ type: 'image/webp' }), blurHash: placeholder(context.getImageData(0, 0, canvas.width, canvas.height).data) };
	} catch {
		return null;
	} finally {
		bitmap?.close();
	}
}

async function* readChunks(stream: ReadableStream<Uint8Array>, signal: AbortSignal, previewParts?: Blob[]) {
	const reader = stream.getReader();
	try {
		for (;;) {
			signal.throwIfAborted();
			const { value, done } = await reader.read();
			if (done) break;
			if (previewParts) previewParts.push(new Blob([new Uint8Array(value)]));
			yield value;
		}
	} finally {
		await reader.cancel();
		reader.releaseLock();
	}
}

async function uploadStreams(origin: string, api: ApiTransport, convId: string, signal: AbortSignal,
	size: number, stream: ReadableStream<Uint8Array>, previewSource: () => Blob | null, previewParts?: Blob[]) {
	async function upload(kind: StreamKind, length: number, chunks: AsyncIterable<Uint8Array>): Promise<EncryptedStream> {
		const capability = generateFileCapability();
		const blobId = toBase64Url(capability[0]);
		const expectedParts = Math.max(1, Math.ceil(length / CHUNK_SIZE));
		const frameSize = (bytes: number) => encodeCbor([new Uint8Array(16), new Uint8Array(32), new Uint8Array(bytes + 16)]).length;
		const expectedBytes = (expectedParts - 1) * frameSize(CHUNK_SIZE) + frameSize(length - (expectedParts - 1) * CHUNK_SIZE);
		await api('heartlink/files/begin', { convId, blobId, expectedBytes, expectedParts, streamKind: kind }, signal);
		let index = 0;
		const result = await encryptAttachment(origin, capability, kind, length, chunks, async frame => {
			await api('heartlink/files/put-part', { convId, blobId, index: index++, ciphertext: frame.buffer }, signal);
		});
		const receipt = await api<{ cipherManifestHash: string }>('heartlink/files/finish', { convId, blobId, manifest: toBase64Url(encodeCbor(result.manifest)) }, signal);
		requireValid(receipt.cipherManifestHash === toBase64Url(hashStructure(result.manifest)));
		return { capability, ...result };
	}

	const original = await upload('original', size, readChunks(stream, signal, previewParts));
	const source = previewSource();
	const preview = source && await thumbnail(source);
	const encryptedPreview = preview && await upload('thumbnail', preview.blob.size, readChunks(preview.blob.stream(), signal));
	return { original, thumbnail: encryptedPreview, blurHash: preview?.blurHash ?? null };
}

export function uploadAttachment(origin: string, api: ApiTransport, convId: string, blob: Blob, signal: AbortSignal) {
	return uploadStreams(origin, api, convId, signal, blob.size, blob.stream(), () => blob);
}

export async function copyDriveAttachment(origin: string, api: ApiTransport, convId: string, fileId: string, signal: AbortSignal) {
	const file = await api<{ url: string; size: number; type: string; name: string }>('drive/files/show', { fileId }, signal);
	requireValid(Number.isSafeInteger(file.size) && file.size >= 0);
	const url = new URL(file.url, origin);
	if (!['https:', 'http:'].includes(url.protocol)) throw new Error('INVALID_HEARTLINK_REQUEST');
	const response = await globalThis.fetch(url, { credentials: 'same-origin', referrerPolicy: 'no-referrer', signal });
	if (!response.ok || !response.body) throw new Error('NETWORK_ERROR');
	const parts: Blob[] | undefined = file.type.startsWith('image/') && typeof OffscreenCanvas !== 'undefined' ? [] : undefined;
	const streams = await uploadStreams(origin, api, convId, signal, file.size, response.body, () => parts ? new Blob(parts, { type: file.type }) : null, parts);
	return { ...streams, name: file.name };
}

export async function downloadAttachment(origin: string, api: ApiTransport, convId: string, stream: EncryptedStream, signal: AbortSignal) {
	const blobId = toBase64Url(stream.manifest[0]);
	const expectedManifest = toBase64Url(encodeCbor(stream.manifest));

	async function* frames() {
		for (let index = 0; index < stream.manifest[3]; index++) {
			signal.throwIfAborted();
			const { ciphertext: frame, manifest } = await api<{ ciphertext: ArrayBuffer | string; manifest: string }>('heartlink/files/get', { convId, blobId, index }, signal);
			requireValid(manifest === expectedManifest);
			yield typeof frame === 'string' ? fromBase64Url(frame) : new Uint8Array(frame);
		}
	}

	const chunks: Blob[] = [];
	await decryptAttachment(origin, stream.capability, stream.manifest, stream.fileHash, frames(), {
		stage: data => { chunks.push(new Blob([new Uint8Array(data)])); },
		commit: () => undefined,
		abort: () => { chunks.length = 0; },
	});
	return new Blob(chunks, { type: 'application/octet-stream' });
}
