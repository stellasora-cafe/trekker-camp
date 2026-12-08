/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import sodium from 'libsodium-wrappers-sumo';
import * as wasm from '../built/index.js';

const [baselinePath, phase1Path] = process.argv.slice(2);
assert.ok(baselinePath && phase1Path, 'Pass the built index.js paths for 4381ebed67 and Phase 1.');
Object.defineProperty(SubtleCrypto, 'supports', { value: () => false, configurable: true });
const baseline = await import(pathToFileURL(baselinePath).href);
const phase1 = await import(pathToFileURL(phase1Path).href);
await sodium.ready;
assert.equal(await wasm.initHeartlinkWasm(), true);

const vectors = JSON.parse(readFileSync(new URL('./vectors/v1-vectors.json', import.meta.url)));
const { origin } = vectors.heartlink;
const seed = Buffer.from(vectors.xwing[0].seed, 'hex');
const eseed = Buffer.from(vectors.xwing[0].eseed, 'hex');
const publicKey = Buffer.from(vectors.xwing[0].pk, 'hex');
const ciphertext = Buffer.from(vectors.xwing[0].ct, 'hex');
const fields = phase1.decodeCbor(Buffer.from(vectors.heartlink.cbor, 'hex'));
const keys = phase1.generateHybridSignKeyPair(Buffer.from(vectors.heartlink.hybrid.edSeed, 'hex'), Buffer.from(vectors.heartlink.hybrid.dsaSeed, 'hex'));
const signature = phase1.hybridSign(origin, 'example', fields, keys.secretKey);
const y = Buffer.from(vectors.heartlink.toprf.output, 'hex');

function sodiumPin() {
	const salt = phase1.hkdfSha256(y, origin, 'pin-salt', ['alice', 1], 16);
	const exported = sodium.crypto_pwhash(64, y, salt, 3, 65536 * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13);
	try {
		return phase1.hkdfSha256(exported, origin, 'pin-slot', ['alice', 'slot', 1, 'vault']);
	} finally {
		salt.fill(0);
		exported.fill(0);
	}
}

assert.equal(Buffer.from(sodiumPin()).toString('hex'), vectors.heartlink.toprf.wrappingKey);

const modes = [baseline, phase1, wasm];
const results = [];

async function measure(label, getOperation, count, warmup, arms = modes, rounds = 7) {
	const ops = arms.map(getOperation);
	for (let i = 0; i < warmup; i++) for (const op of ops) await op();
	const samples = ops.map(() => []);
	for (let round = 0; round < rounds; round++) {
		for (let i = 0; i < ops.length; i++) {
			const index = (round + i) % ops.length;
			const start = performance.now();
			for (let repeat = 0; repeat < count; repeat++) await ops[index]();
			samples[index].push((performance.now() - start) / count);
		}
	}
	const medians = samples.map(sample => sample.sort((a, b) => a - b)[Math.floor(sample.length / 2)]);
	results.push({ operation: label, baseline: medians[0], phase1: medians[1], wasm: medians[2], libsodium: medians[3] });
}

await measure('X-Wing keygen', lib => () => lib.xwingKeyGenFromSeed(seed), 24, 12);
await measure('X-Wing encaps', lib => () => lib.xwingEncapsulateDerand(publicKey, eseed), 24, 12);
await measure('X-Wing decaps', lib => () => lib.xwingDecapsulate(seed, ciphertext), 24, 12);
await measure('Hybrid sign', lib => () => lib.hybridSign(origin, 'example', fields, keys.secretKey), 24, 12);
await measure('Hybrid verify', lib => () => lib.hybridVerify(origin, 'example', fields, signature, keys.publicKey), 24, 12);
await measure('PIN Argon2id (SubtleCrypto disabled)', lib => lib === sodium ? sodiumPin : () => lib.derivePinWrappingKey(y, origin, 'alice', 'slot', 1, 'vault'), 1, 2, [...modes, sodium]);

for (const mebibytes of [1, 4]) {
	const data = Uint8Array.from({ length: mebibytes * 1024 * 1024 }, (_, i) => i % 251);
	const cap = phase1.generateFileCapability();
	const input = [];
	for (let offset = 0; offset < data.length; offset += phase1.CHUNK_SIZE) {
		input.push(data.subarray(offset, offset + phase1.CHUNK_SIZE));
	}
	const frames = [];
	const { manifest, fileHash } = await phase1.encryptAttachment(origin, cap, 'original', data.length, input, frame => { frames.push(frame); });
	const sink = { stage() {}, commit() {}, abort() {} };
	await measure(`${mebibytes} MiB attachment encrypt`, lib => () => lib.encryptAttachment(origin, cap, 'original', data.length, input, () => {}), 8, 5);
	await measure(`${mebibytes} MiB attachment decrypt`, lib => () => lib.decryptAttachment(origin, cap, manifest, fileHash, frames, sink), 8, 5);
}

console.log(`${process.version}, ${process.platform}/${process.arch}, ${cpus()[0].model}, milliseconds per operation (median of seven rotating batches)`);
console.table(results.map(({ operation, baseline, phase1, wasm, libsodium }) => ({
	operation, '4381ebed67': baseline.toFixed(3), 'Phase 1 JS': phase1.toFixed(3),
	'Phase 2 WASM': wasm.toFixed(3), libsodium: libsodium?.toFixed(3) ?? '—',
})));
