/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { spawn } from 'node:child_process';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { NativeAccelClient, extractMfmEntitiesFast, hmacSha256HexFast, htmlToPlainTextFast } from '../../../src/misc/native-accel.js';

vi.mock('node:child_process', async importOriginal => {
	const original = await importOriginal<typeof import('node:child_process')>();
	return { ...original, spawn: vi.fn(original.spawn) };
});

const clients: NativeAccelClient[] = [];

function client(binary: string, timeout?: number): NativeAccelClient {
	const instance = new NativeAccelClient(binary, timeout);
	clients.push(instance);

	return instance;
}

afterEach(() => {
	for (const instance of clients.splice(0)) instance.dispose();
	vi.mocked(spawn).mockReset();
});

describe('native acceleration', () => {
	const html = '<p title="a>b">Camp&nbsp;&amp; &#x1f600;</p><SCRIPT>if (a < b) c()</script><style>x</style><noscript>hidden</noscript>  hi';
	const text = '@user@camp.example #星塔 :wave: @user@camp.example `#skip` ```\n@skip\n``` https://camp.example/#tag.';
	const entities = {
		mentions: ['@user@camp.example'], hashtags: ['#星塔'], emojis: [':wave:'], urls: ['https://camp.example/#tag'],
	};
	const hmac = 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8';

	test.each(['', 'camp-native-rs-does-not-exist'])('fallback with binary %j', async binary => {
		const instance = client(binary);
		expect(await htmlToPlainTextFast(html, instance)).toBe('Camp & 😀 hi');
		expect(await extractMfmEntitiesFast(text, instance)).toEqual(entities);
		expect(await hmacSha256HexFast('key', 'The quick brown fox jumps over the lazy dog', instance)).toBe(hmac);
		if (!binary) expect(spawn).not.toHaveBeenCalled();
	});

	test('multiplexes reversed replies, recovers after exit, and disposes pending work', async () => {
		const original = await vi.importActual<typeof import('node:child_process')>('node:child_process');
		const script = [
			"const input = require('node:readline').createInterface({ input: process.stdin });",
			'let first;',
			'input.on("line", line => {',
			'  const { id, op } = JSON.parse(line);',
			'  const answer = () => console.log(JSON.stringify({ id, ok: true, result: op }));',
			'  if (op === "exit") process.exit(1);',
			'  if (op === "hold") return;',
			'  if (op === "first") { first = answer; return; }',
			'  answer(); first?.();',
			'});',
		].join('\n');
		vi.mocked(spawn).mockImplementation(() => original.spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] }));
		const instance = client('fixture');
		expect(await Promise.all([instance.request('first'), instance.request('second')])).toEqual(['first', 'second']);
		expect(await instance.request('exit')).toBeUndefined();
		expect(await instance.request('restarted')).toBe('restarted');
		const pending = instance.request('hold');
		instance.dispose();
		expect(await pending).toBeUndefined();
		expect(await htmlToPlainTextFast(html, instance)).toBe('Camp & 😀 hi');
		expect(spawn).toHaveBeenCalledTimes(2);
	});

	test('times out an unresponsive worker and serves the fallback', async () => {
		const original = await vi.importActual<typeof import('node:child_process')>('node:child_process');
		vi.mocked(spawn).mockImplementation(() => original.spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'ignore'] }));
		expect(await htmlToPlainTextFast(html, client('fixture', 50))).toBe('Camp & 😀 hi');
	});

	test.skipIf(!process.env.CAMP_NATIVE_RS_BIN)('release worker serves the same results as the fallback', async () => {
		const instance = client(process.env.CAMP_NATIVE_RS_BIN!);
		expect(await instance.request('ping')).toBe('pong');
		expect(await instance.request('html_to_plain_text', { html })).toBe('Camp & 😀 hi');
		expect(await instance.request('extract_mfm', { text })).toEqual(entities);
		expect(await instance.request('hmac_sha256', { key: 'key', data: 'The quick brown fox jumps over the lazy dog' })).toBe(hmac);
	});
});
