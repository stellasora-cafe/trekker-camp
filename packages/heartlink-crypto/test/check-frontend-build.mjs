/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import process from 'node:process';

const [baseline, candidate, option] = process.argv.slice(2);
assert.ok(baseline && candidate, 'Pass the Phase 1 and Phase 2 _frontend_vite_ output directories.');

function closure(dir) {
	const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
	const entries = new Set();

	function visit(key) {
		const chunk = manifest[key];
		assert.ok(chunk, `Missing static import ${key}`);
		if (entries.has(chunk)) return;
		entries.add(chunk);
		assert.equal([key, chunk.file, ...(chunk.assets ?? [])].some(file => /heartlink-crypto|heartlink_crypto_wasm|\.wasm$/i.test(file)), false);
		for (const dependency of chunk.imports ?? []) visit(dependency);
	}

	visit('src/_boot_.ts');
	return [...entries];
}

function transferredBytes(dir, entries, locale) {
	let bytes = 0;
	for (const { file } of entries) {
		const chunk = readFileSync(join(dir, locale, basename(file)));
		assert.equal(/heartlink_abi_version|heartlink_crypto_wasm|pin-salt|argon2id_pin/.test(chunk.toString('utf8')), false, `${locale}/${file}`);
		bytes += chunk.length;
	}
	return bytes;
}

const before = closure(baseline);
const after = closure(candidate);
assert.equal(after.length, before.length);
for (const locale of ['scripts', 'zh-CN', 'zh-TW', 'ja-JP']) {
	const previous = transferredBytes(baseline, before, locale);
	const current = transferredBytes(candidate, after, locale);
	assert.equal(current, previous, locale);
	console.log(`${locale} ${after.length} static chunks, ${current} bytes (+0)`);
}

const files = readdirSync(candidate);
const assets = files.filter(file => /^heartlink_crypto_wasm-.*\.wasm$/.test(file));
const workers = files.filter(file => /^heartlink\.worker-.*\.js$/.test(file));
assert.equal(workers.length, 1);
const worker = readFileSync(join(candidate, workers[0]), 'utf8');
if (option === '--js-only') {
	assert.equal(assets.length, 0);
	assert.equal(worker.includes('/vite/heartlink_crypto_wasm-'), false);
	console.log('Worker builds without the optional WASM asset');
} else {
	assert.equal(assets.length, 1);
	assert.ok(worker.includes(`/vite/${assets[0]}`));
	const binary = readFileSync(join(candidate, assets[0]));
	assert.deepEqual(binary, readFileSync(new URL('../built/heartlink_crypto_wasm.wasm', import.meta.url)));
	assert.ok(WebAssembly.validate(binary));
	console.log(`${workers[0]} references ${assets[0]} (${binary.length} bytes)`);
}
