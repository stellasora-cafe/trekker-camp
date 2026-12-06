/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { access, mkdir, open as openFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { Injectable } from '@nestjs/common';
import { decodeCbor, encodeCbor, open, randomBytes, seal, toBase64Url, unwrapKey, xwingKeyGenFromSeed } from '@trekker-camp/heartlink-crypto';
import type { Cbor, Envelope, Sealed } from '@trekker-camp/heartlink-crypto';
import { canReadCaseKeys } from './moderation-transport.js';
import { HeartlinkKeyService } from './HeartlinkKeyService.js';
import { check, pack, tuple, unpack } from './protocol.js';

// This directory is a dedicated moderation key volume outside the business DB and its backups.
@Injectable()
export class HeartlinkCaseKeyService {
	constructor(private keys: HeartlinkKeyService) {}

	private path(id: string) {
		const root = process.env.HEARTLINK_CASE_KEYS_DIR;
		check(canReadCaseKeys() && root && isAbsolute(root) && /^[0-9a-f-]{36}$/.test(id));
		return join(root, id);
	}

	private journal() {
		const directory = process.env.HEARTLINK_CASE_ERASURES_DIR;
		const keys = process.env.HEARTLINK_CASE_KEYS_DIR;
		check(canReadCaseKeys() && directory && keys && isAbsolute(directory));
		const base = resolve(directory) + sep;
		const volume = resolve(keys) + sep;
		check(!base.startsWith(volume) && !volume.startsWith(base));
		return directory;
	}

	private async erasure(id: string) {
		try { await access(join(this.journal(), id)); return true; } catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
			throw error;
		}
	}

	private async secret(id: string) {
		const path = this.path(id);
		check(!await this.erasure(id), 'material');
		return readFile(path);
	}

	/** Replay erasures before exposing a restored key volume to requests. */
	public async recover() {
		const directory = this.journal();
		await mkdir(directory, { recursive: true, mode: 0o700 });
		for (const file of await readdir(directory)) {
			if (/^[0-9a-f-]{36}$/.test(file)) await rm(this.path(file), { force: true });
		}
	}

	public async reserve(id: string) {
		const path = this.path(id);
		check(!await this.erasure(id), 'material');
		const secret = randomBytes(64);
		try {
			await mkdir(process.env.HEARTLINK_CASE_KEYS_DIR!, { mode: 0o700, recursive: true });
			await writeFile(path, secret, { mode: 0o600, flag: 'wx' });
			return toBase64Url(xwingKeyGenFromSeed(secret.subarray(0, 32)).publicKey);
		} finally { secret.fill(0); }
	}

	public async destroy(id: string) {
		const path = this.path(id);
		const journal = this.journal();
		await mkdir(journal, { recursive: true, mode: 0o700 });
		const marker = await openFile(join(journal, id), 'a', 0o600);
		try { await marker.sync(); } finally { await marker.close(); }
		if (process.platform !== 'win32') {
			const directory = await openFile(journal, 'r');
			try { await directory.sync(); } finally { await directory.close(); }
		}
		await rm(path, { force: true });
	}

	public async disclose(id: string, binding: Cbor, input: string) {
		const [envelope, ciphertext] = tuple(unpack(input), 2);
		const secret = await this.secret(id);
		try {
			const { publicKey, secretKey } = xwingKeyGenFromSeed(secret.subarray(0, 32));
			try {
				const batchKey = await unwrapKey(this.keys.origin, secretKey, publicKey, envelope as Envelope, ['case-key', binding]);
				try {
					const plaintext = await open(batchKey, this.keys.origin, ['case-evidence', binding], ciphertext as Sealed);
					try { return decodeCbor(plaintext, { maxDepth: 64, maxItems: 200000 }); } finally { plaintext.fill(0); }
				} finally { batchKey.fill(0); }
			} finally { secretKey.fill(0); }
		} finally { secret.fill(0); }
	}

	public async encrypt(id: string, context: Cbor, value: Cbor) {
		const secret = await this.secret(id);
		try { return pack(await seal(secret.subarray(32), this.keys.origin, context, encodeCbor(value))); } finally { secret.fill(0); }
	}

	public async decrypt(id: string, context: Cbor, value: string) {
		const secret = await this.secret(id);
		try {
			const bytes = await open(secret.subarray(32), this.keys.origin, context, unpack(value) as Sealed);
			try { return decodeCbor(bytes); } finally { bytes.fill(0); }
		} finally { secret.fill(0); }
	}
}
