/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { decodeCbor, encodeCbor, hashStructure, open, randomBytes, seal, toBase64Url } from '@trekker-camp/heartlink-crypto';
import type { Sealed } from '@trekker-camp/heartlink-crypto';
import { MemoryAgentKeyStore } from './keystore.js';
import type { AgentKeyMaterial } from './keystore.js';

export class EncryptedFileAgentKeyStore extends MemoryAgentKeyStore {
	#directory: string;
	#origin: string;
	#wrappingKey: Uint8Array;

	constructor(material: AgentKeyMaterial, options: { directory: string; origin: string; wrappingKey: Uint8Array }) {
		super(material);
		if (options.wrappingKey.length !== 32) throw new Error('Invalid wrapping key');
		this.#directory = resolve(options.directory);
		this.#origin = new URL(options.origin).origin;
		this.#wrappingKey = Uint8Array.from(options.wrappingKey);
	}

	#entry(key: string) {
		return join(this.#directory, toBase64Url(hashStructure(['agent-keystore', this.#origin, key])));
	}

	override async read(key: string) {
		try {
			const sealed = decodeCbor(await readFile(this.#entry(key))) as Sealed;
			return await open(this.#wrappingKey, this.#origin, ['agent-keystore', key], sealed);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
			throw new Error('Agent keystore read failed');
		}
	}

	override async write(key: string, value: Uint8Array) {
		const target = this.#entry(key);
		const temporary = target + '.' + toBase64Url(randomBytes(16)) + '.tmp';
		try {
			const sealed = await seal(this.#wrappingKey, this.#origin, ['agent-keystore', key], value);
			await mkdir(this.#directory, { recursive: true, mode: 0o700 });
			await writeFile(temporary, encodeCbor(sealed), { flag: 'wx', mode: 0o600, flush: true });
			await rename(temporary, target);
		} catch {
			await unlink(temporary).catch(() => undefined);
			throw new Error('Agent keystore write failed');
		}
	}
}
