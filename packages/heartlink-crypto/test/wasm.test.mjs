/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import test from 'node:test';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import * as hl from '../built/index.js';
import { systemEntropy } from '../built/entropy.js';
import { fixed, hex, origin, unhex } from './fixtures.mjs';
import { heartlinkVectors } from './vector-cases.mjs';

const artifact = new URL('../built/heartlink_crypto_wasm.wasm', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('./vectors/v1-vectors.json', import.meta.url)));
const cap = [fixed(16, 11), fixed(32, 13), fixed(32, 17)];
const size = 2 * 1024 * 1024;
const plain = Uint8Array.from({ length: size }, (_, i) => i % 251);

async function encrypt() {
	const original = systemEntropy.fill;
	systemEntropy.fill = target => target.fill(19);
	try {
		const frames = [];
		const result = await hl.encryptAttachment(origin, cap, 'original', size,
			[plain.subarray(0, 13), plain.subarray(13, size - 111), plain.subarray(size - 111)], frame => { frames.push(frame); });
		return { ...result, frames };
	} finally {
		systemEntropy.fill = original;
	}
}

async function decrypt({ manifest, fileHash, frames }, expectAbort = false) {
	let index = 0;
	let commits = 0;
	let aborts = 0;
	const result = hl.decryptAttachment(origin, cap, manifest, fileHash, frames, {
		stage(part) {
			assert.deepEqual(part, plain.subarray(index, index + part.length));
			index += part.length;
		},
		commit() { commits++; },
		abort() { aborts++; },
	});
	if (expectAbort) await assert.rejects(result);
	else await result;
	assert.equal(index, size);
	assert.equal(commits, expectAbort ? 0 : 1);
	assert.equal(aborts, expectAbort ? 1 : 0);
	return index;
}

if (!isMainThread) {
	assert.equal(hl.isHeartlinkWasmReady(), false);
	const operations = {
		keyGen: hl.xwingKeyGenFromSeed,
		encap: hl.xwingEncapsulateDerand,
		decap: hl.xwingDecapsulate,
		sign: hl.hybridSign,
		verify: hl.hybridVerify,
		encrypt,
		decrypt,
	};
	parentPort.on('message', async ([operation, args]) => {
		try {
			parentPort.postMessage({ value: await operations[operation](...args) });
		} catch (error) {
			parentPort.postMessage({ error });
		}
	});
} else {
	test('accelerator load errors and unavailable WebAssembly leave JS callable', async t => {
		const kat = vectors.xwing[0];
		assert.equal(await hl.initHeartlinkWasm(Uint8Array.of(0)), false);
		assert.equal(await hl.initHeartlinkWasm(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)), false);
		t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
		assert.equal(await hl.initHeartlinkWasm('https://example.invalid/missing.wasm'), false);
		t.mock.method(WebAssembly, 'instantiate', async () => { throw new Error('WASM blocked'); });
		assert.equal(await hl.initHeartlinkWasm(Uint8Array.of(0)), false);
		assert.equal(hl.isHeartlinkWasmReady(), false);
		assert.equal(hex(hl.xwingKeyGenFromSeed(unhex(kat.seed)).publicKey), kat.pk);
	});

	test('WASM matches the frozen protocol and interoperates with a separate JS-only realm', { skip: !existsSync(artifact) }, async t => {
		const worker = new Worker(new URL(import.meta.url), { execArgv: [] });
		t.after(() => worker.terminate());

		async function js(operation, ...args) {
			const reply = once(worker, 'message');
			worker.postMessage([operation, args]);
			const [{ value, error }] = await reply;
			if (error) throw error;
			return value;
		}

		const calls = new Map();
		const successes = new Set();
		let memory;
		let stackTop;
		let trap = false;
		const instantiate = WebAssembly.instantiate;
		t.mock.method(WebAssembly, 'instantiate', async (...args) => {
			const { instance } = await instantiate(...args);
			const exports = { ...instance.exports };
			memory = exports.memory;
			stackTop = exports.__stack_pointer.value;
			for (const [name, fn] of Object.entries(exports)) {
				if (typeof fn !== 'function') continue;
				exports[name] = (...params) => {
					calls.set(name, (calls.get(name) ?? 0) + 1);
					if (trap && name === 'xwing_keygen_from_seed') throw new WebAssembly.RuntimeError('simulated trap');
					if (name === 'dealloc') {
						const [ptr, length] = params;
						assert.equal(new Uint8Array(memory.buffer, ptr, length).some(byte => byte !== 0), false, 'ABI scratch is clear at release');
					}
					const result = fn(...params);
					if (result === 1 || name.startsWith('sha384_')) successes.add(name);
					return result;
				};
			}
			return { instance: { exports } };
		});
		t.mock.method(SubtleCrypto, 'supports', () => false);
		const loading = hl.initHeartlinkWasm(readFileSync(artifact));
		assert.equal(hl.isHeartlinkWasmReady(), false);
		assert.equal(hl.initHeartlinkWasm(artifact), loading);
		assert.equal(await loading, true);
		assert.equal(await hl.initHeartlinkWasm(Uint8Array.of(0)), true);
		assert.equal(calls.get('heartlink_abi_version'), 1);

		for (const kat of vectors.xwing) {
			const [seed, eseed] = [unhex(kat.seed), unhex(kat.eseed)];
			const keys = hl.xwingKeyGenFromSeed(seed);
			assert.deepEqual(keys, await js('keyGen', seed));
			assert.equal(hex(keys.publicKey), kat.pk);
			assert.equal(hex(keys.secretKey), kat.sk);
			const wasmEncap = hl.xwingEncapsulateDerand(keys.publicKey, eseed);
			const jsEncap = await js('encap', keys.publicKey, eseed);
			assert.deepEqual(wasmEncap, jsEncap);
			assert.equal(hex(wasmEncap.ciphertext), kat.ct);
			assert.equal(hex(hl.xwingDecapsulate(seed, jsEncap.ciphertext)), kat.ss);
			assert.equal(hex(await js('decap', seed, wasmEncap.ciphertext)), kat.ss);
		}

		const kat = vectors.xwing[0];
		const badCt = unhex(kat.ct);
		badCt[0] ^= 1;
		assert.deepEqual(hl.xwingDecapsulate(unhex(kat.seed), badCt), await js('decap', unhex(kat.seed), badCt));
		const badPk = unhex(kat.pk);
		badPk.fill(0, 1184);
		assert.throws(() => hl.xwingEncapsulateDerand(badPk, unhex(kat.eseed)));
		badPk[0] = 0xff;
		badPk[1] |= 0x0f;
		badPk.set(unhex(kat.pk).subarray(1184), 1184);
		assert.throws(() => hl.xwingEncapsulateDerand(badPk, unhex(kat.eseed)));
		for (const lowOrder of [fixed(32, 0), Uint8Array.of(1, ...new Uint8Array(31)), unhex('ed' + 'ff'.repeat(30) + '7f')]) {
			const ct = unhex(kat.ct);
			ct.set(lowOrder, 1088);
			assert.deepEqual(hl.xwingDecapsulate(unhex(kat.seed), ct), await js('decap', unhex(kat.seed), ct));
		}

		assert.deepEqual(await heartlinkVectors(), vectors.heartlink);
		const keys = hl.generateHybridSignKeyPair(fixed(32, 1), fixed(32, 2));
		const fields = hl.decodeCbor(unhex(vectors.heartlink.cbor));
		const [role, args] = ['example', [origin, 'example', fields]];
		const wasmSig = hl.hybridSign(...args, keys.secretKey);
		const jsSig = await js('sign', ...args, keys.secretKey);
		assert.deepEqual(wasmSig, jsSig);
		assert.equal(hl.hybridVerify(...args, jsSig, keys.publicKey), true);
		assert.equal(await js('verify', ...args, wasmSig, keys.publicKey), true);
		const badSig = [new Uint8Array(wasmSig[0]), new Uint8Array(wasmSig[1])];
		badSig[1][0] ^= 1;
		assert.equal(hl.hybridVerify(origin, role, fields, badSig, keys.publicKey), false);
		const malformedDsa = new Uint8Array(keys.secretKey[1]);
		malformedDsa[128] = 0xff;
		assert.throws(() => hl.hybridSign(origin, role, fields, [keys.secretKey[0], malformedDsa]));

		const jsFile = await js('encrypt');
		const wasmFile = await encrypt();
		assert.deepEqual(wasmFile, jsFile);
		assert.equal(await decrypt(jsFile), size);
		assert.equal(await js('decrypt', wasmFile), size);
		wasmFile.fileHash[0] ^= 1;
		await decrypt(wasmFile, true);
		assert.equal(calls.get('sha384_new'), 6);
		assert.equal(calls.get('sha384_destroy'), 6);
		for (const name of [
			'xwing_keygen_from_seed', 'xwing_encaps_derand', 'xwing_decaps', 'mldsa65_keygen', 'mldsa65_sign',
			'mldsa65_verify', 'ed25519_keygen', 'ed25519_sign', 'argon2id_pin', 'sha384_update', 'sha384_finish',
		]) assert.ok(successes.has(name), `${name} succeeded in WASM`);
		assert.equal(new Uint8Array(memory.buffer, 0, stackTop).some(byte => byte !== 0), false, 'dead WASM stack is clear');
		assert.equal(hl.isHeartlinkWasmReady(), true);
		trap = true;
		assert.equal(hex(hl.xwingKeyGenFromSeed(unhex(kat.seed)).publicKey), kat.pk);
		assert.equal(hl.isHeartlinkWasmReady(), false);
		assert.equal(new Uint8Array(memory.buffer).some(byte => byte !== 0), false, 'retired WASM memory is clear');
		trap = false;
		assert.equal(await hl.initHeartlinkWasm(artifact.href), true);
	});
}
