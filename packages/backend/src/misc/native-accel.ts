/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

type Worker = ChildProcessByStdio<Writable, Readable, null>;
type Fields = Record<string, string | number>;
export type MfmEntities = {
	mentions: string[];
	hashtags: string[];
	emojis: string[];
	urls: string[];
};

export class NativeAccelClient {
	private readonly binary: string | undefined;
	private readonly timeoutMs: number;
	private worker?: Worker;
	private disposed = false;
	private nextId = 0;
	private readonly pending = new Map<number, (value: unknown) => void>();

	constructor(binary = process.env.CAMP_NATIVE_RS_BIN, timeoutMs = 2000) {
		this.binary = binary;
		this.timeoutMs = timeoutMs;
	}

	private stop(worker: Worker): void {
		if (this.worker !== worker) return;
		this.worker = undefined;
		for (const finish of [...this.pending.values()]) finish(undefined);
		worker.kill();
	}

	private start(binary: string): Worker {
		const worker = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
		this.worker = worker;
		const stop = () => this.stop(worker);
		worker.once('error', stop);
		worker.once('close', stop);
		worker.stdin.on('error', stop);
		worker.stdout.on('error', stop);
		const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity });
		lines.on('error', stop);
		lines.once('close', stop);
		lines.on('line', line => {
			if (this.worker !== worker) return;
			try {
				const reply = JSON.parse(line);
				if (!Number.isSafeInteger(reply.id) || typeof reply.ok !== 'boolean') {
					stop();
					return;
				}
				this.pending.get(reply.id)?.(reply.ok ? reply.result : undefined);
			} catch {
				stop();
			}
		});
		return worker;
	}

	/** Resolves to undefined when the optional worker cannot serve this call. */
	public async request(op: string, fields: Fields = {}): Promise<unknown> {
		if (!this.binary || this.disposed) return undefined;
		try {
			const worker = this.worker ?? this.start(this.binary);
			const id = ++this.nextId;
			const line = JSON.stringify({ ...fields, op, id });
			return await new Promise<unknown>(resolve => {
				const timeout = setTimeout(() => this.stop(worker), this.timeoutMs);
				timeout.unref();
				this.pending.set(id, value => {
					clearTimeout(timeout);
					this.pending.delete(id);
					resolve(value);
				});
				worker.stdin.write(line + '\n', error => {
					if (error) this.stop(worker);
				});
			});
		} catch {
			return undefined;
		}
	}

	public dispose(): void {
		this.disposed = true;
		if (this.worker) this.stop(this.worker);
	}
}

export const nativeAccel = new NativeAccelClient();

const namedEntities = new Map(Object.entries({
	amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ',
	copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–',
}));

function decodeEntity(name: string): string {
	const named = namedEntities.get(name);
	if (named != null) return named;
	const hex = name[1]?.toLowerCase() === 'x';
	const value = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
	if (name.startsWith('#') && value >= 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)) {
		return String.fromCodePoint(value);
	}
	return '&' + name + ';';
}

function tagEnd(html: string, start: number): number {
	let quote = '';
	for (let i = start; i < html.length; i++) {
		const c = html[i];
		if (quote) {
			if (quote === c) quote = '';
		} else if (c === '"' || c === '\'') {
			quote = c;
		} else if (c === '>') {
			return i + 1;
		}
	}
	return -1;
}

function plainText(html: string): string {
	const parts: string[] = [];
	const token = /<!--|<\/?(?=[a-z!?])|&(#(?:x[0-9a-f]+|[0-9]+)|[a-z]+);/gi;
	const rawTag = /(script|style|noscript)(?=[\t\n\f\r />])/iy;
	let index = 0;
	for (let match = token.exec(html); match; match = token.exec(html)) {
		parts.push(html.slice(index, match.index));
		index = token.lastIndex;
		if (match[1]) {
			parts.push(decodeEntity(match[1]));
			continue;
		}
		if (match[0] === '<!--') {
			const end = html.indexOf('-->', index);
			index = end < 0 ? html.length : end + 3;
		} else {
			const endOfTag = tagEnd(html, index);
			if (endOfTag < 0) {
				parts.push(html.slice(match.index));
				index = html.length;
				break;
			}
			rawTag.lastIndex = index;
			index = endOfTag;
			const raw = match[0] === '<' && rawTag.exec(html);
			if (raw) {
				const close = /<\/(script|style|noscript)(?=[\t\n\f\r />])/gi;
				close.lastIndex = index;
				let end = close.exec(html);
				while (end && end[1].toLowerCase() !== raw[1].toLowerCase()) end = close.exec(html);
				const endOfClose = end ? tagEnd(html, close.lastIndex) : -1;
				index = endOfClose < 0 ? html.length : endOfClose;
			}
		}
		parts.push(' ');
		token.lastIndex = index;
	}
	parts.push(html.slice(index));
	return parts.join('').replace(/\p{White_Space}+/gu, ' ').replace(/^ | $/g, '');
}

function trimSuffix(value: string, chars: string): string {
	let end = value.length;
	while (end > 0 && chars.includes(value[end - 1])) end--;
	return value.slice(0, end);
}

function extractEntities(text: string): MfmEntities {
	const found = { mentions: new Set<string>(), hashtags: new Set<string>(), emojis: new Set<string>(), urls: new Set<string>() };
	const tokens = /`+|https?:\/\/[^\p{White_Space}<>"'`]*|@[\w-]+(?:@[a-zA-Z0-9.-]+)?|#[\p{L}\p{N}_]+|:\w+:/gu;
	let delimiter = 0;
	for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
		const value = match[0];
		if (value[0] === '`') {
			if (delimiter === 0) delimiter = value.length;
			else if (value.length === delimiter) delimiter = 0;
		} else if (delimiter === 0) {
			switch (value[0]) {
				case '@': {
					const host = value.indexOf('@', 1);
					const mention = host < 0 ? value : trimSuffix(value, '.-').replace(/@$/, '');
					found.mentions.add(mention);
					break;
				}
				case '#': found.hashtags.add(value); break;
				case ':': found.emojis.add(value); break;
				default: {
					const url = trimSuffix(value, '.,!?;:');
					if (!url.endsWith('//')) found.urls.add(url);
				}
			}
		}
	}
	return {
		mentions: [...found.mentions],
		hashtags: [...found.hashtags],
		emojis: [...found.emojis],
		urls: [...found.urls],
	};
}

export async function htmlToPlainTextFast(html: string, client = nativeAccel): Promise<string> {
	const value = await client.request('html_to_plain_text', { html });
	return typeof value === 'string' ? value : plainText(html);
}

function isEntities(value: unknown): value is MfmEntities {
	return typeof value === 'object' && value != null && ['mentions', 'hashtags', 'emojis', 'urls'].every(key => {
		const list: unknown = Reflect.get(value, key);
		return Array.isArray(list) && list.every(item => typeof item === 'string');
	});
}

export async function extractMfmEntitiesFast(text: string, client = nativeAccel): Promise<MfmEntities> {
	const value = await client.request('extract_mfm', { text });
	return isEntities(value) ? value : extractEntities(text);
}

export async function hmacSha256HexFast(key: string, data: string, client = nativeAccel): Promise<string> {
	const value = await client.request('hmac_sha256', { key, data });
	return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : createHmac('sha256', key).update(data).digest('hex');
}

export async function blurhashFast(
	rgba: Uint8Array,
	width: number,
	height: number,
	xComp: number,
	yComp: number,
	client = nativeAccel,
): Promise<string | undefined> {
	const value = await client.request('blurhash', {
		width,
		height,
		xComp,
		yComp,
		rgbaBase64: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength).toString('base64'),
	});
	return typeof value === 'string' && value.length >= 6 ? value : undefined;
}
