/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const output = new URL('./built/heartlink_crypto_wasm.wasm', import.meta.url);
const crate = new URL('../../services/heartlink-crypto-wasm/Cargo.toml', import.meta.url);
const target = 'wasm32-unknown-unknown';
const optional = process.argv.includes('--optional');

function hasWasmTarget() {
	const probe = spawnSync('rustc', ['--print', 'target-libdir', '--target', target], {
		encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
	});
	if (probe.status !== 0) return false;
	const libdir = (probe.stdout ?? '').trim();
	if (!libdir || !existsSync(libdir)) return false;
	try {
		return readdirSync(libdir).some(file => file.startsWith('libcore-') && file.endsWith('.rlib'));
	} catch {
		return false;
	}
}

if (optional && !hasWasmTarget()) {
	rmSync(output, { force: true });
	console.warn(`Heartlink uses JavaScript because Cargo or the ${target} Rust target is unavailable.`);
	process.exit(0);
}

const result = spawnSync('cargo', ['build', '--locked', '--release', '--target', target,
	'--manifest-path', fileURLToPath(crate), '--message-format=json-render-diagnostics'], {
	encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024,
});

let artifact;
let missingToolchain = result.error?.code === 'ENOENT';
for (const line of (result.stdout ?? '').split('\n')) {
	if (!line.trim()) continue;
	const entry = JSON.parse(line);
	if (entry.reason === 'compiler-artifact') artifact = entry.filenames.find(file => file.endsWith('heartlink_crypto_wasm.wasm')) ?? artifact;
	if (entry.reason === 'compiler-message') {
		const { message } = entry;
		process.stderr.write(message.rendered ?? message.message + '\n');
		missingToolchain ||= message.code?.code === 'E0463' && message.message === 'can\'t find crate for `core`';
	}
}

if (result.status === 0 && artifact) {
	mkdirSync(new URL('.', output), { recursive: true });
	copyFileSync(artifact, output);
} else {
	rmSync(output, { force: true });
	if (!optional || !missingToolchain) throw result.error ?? new Error(`Heartlink WASM build failed (${result.status}).`);
	console.warn(`Heartlink uses JavaScript because Cargo or the ${target} Rust target is unavailable.`);
}
