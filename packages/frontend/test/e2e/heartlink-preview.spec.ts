/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from './fixtures.js';

// Run against a disposable cf-preview instance using CAMP_PREVIEW_URL and PREVIEW_ADMIN_PASSWORD.
// pnpm --filter frontend test:e2e heartlink-preview.spec.ts
const origin = process.env.CAMP_PREVIEW_URL;
const password = process.env.PREVIEW_ADMIN_PASSWORD;
test.skip(!origin || !password, 'Needs an isolated preview with seeded accounts and three vault nodes');
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('a signed request becomes encrypted on the first reply and recovers on a third device', async ({ browser }) => {
	test.setTimeout(150000);
	if (!origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !password) throw new Error('Expected a loopback preview');
	const start = Number(process.env.CAMP_PREVIEW_TEST_START ?? 1);
	if (!Number.isInteger(start) || start < 1 || start >= 100) throw new Error('Invalid preview account range');
	const pin = String(randomInt(100000, 1000000));
	const nextPin = String((Number(pin) - 100000 + randomInt(1, 900000)) % 900000 + 100000);
	const contexts: BrowserContext[] = [];
	const errors: string[] = [];
	const term = '心链验收';
	const firstMessage = term + '甲';
	const followUp = term + '再次联系';
	const secondMessage = term + '乙';
	const retryMessage = term + '补发';
	const composer = (page: Page) => page.locator('textarea[placeholder]:visible').first();
	const submit = (page: Page) => page.locator('button[title="发送"]:visible').first();
	const codes = (page: Page) => page.locator('input[autocomplete="one-time-code"]:visible');

	async function api(endpoint: string, data: Record<string, unknown>, expected = 200) {
		const res = await fetch(origin + '/api/' + endpoint, {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
			headers: { 'content-type': 'application/json', 'x-camp-client': 'web-v1' },
			body: JSON.stringify(data),
		});
		if (res.status !== expected) throw new Error(endpoint + ' returned HTTP ' + res.status);
		return res.json();
	}

	async function freshAccount(index: number) {
		const username = 'test' + index;
		const { i } = await api('signin-flow', { username, password });
		const me = await api('i', { i });
		if (!i || me.username !== username || me.isAdmin || me.host !== null) throw new Error('Expected a local preview test account');
		const state = await api('heartlink/devices/list', { i }, 409);
		expect(state.error.code).toBe('UPGRADE_REQUIRED');
		return { ...me, id: String(me.id), token: String(i) };
	}

	async function device(account: Awaited<ReturnType<typeof freshAccount>>, width: number, height: number) {
		const context = await browser.newContext({
			viewport: { width, height }, locale: 'zh-CN', serviceWorkers: 'block',
			storageState: { cookies: [], origins: [{ origin: origin!, localStorage: [
				{ name: 'account', value: JSON.stringify(account) },
				{ name: 'lang', value: 'zh-CN' },
				{ name: 'modifiedVersionMustProminentlyOfferInAgplV3Section13Read', value: 'true' },
			] }] },
		});
		contexts.push(context);
		await context.route('**/*', route => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.origin !== origin) return route.abort();
			if (url.pathname === '/api/heartlink/dm/request') {
				const { text, signature } = request.postDataJSON();
				if (![firstMessage, followUp].includes(text) || !signature) errors.push('unexpected unencrypted message');
			} else if (url.pathname.startsWith('/api/') && (url.pathname === '/api/chat/messages/search' ||
				request.postData()?.includes(term) || decodeURIComponent(url.search).includes(term))) errors.push('plaintext query or message');
			return route.continue();
		});
		const page = await context.newPage();
		page.setDefaultTimeout(20000);
		page.on('pageerror', error => errors.push(error.name));
		return page;
	}

	async function open(page: Page, path: string) {
		await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
		const wizard = page.getByTestId('user-setup-continue').first();
		const entry = path === '/chat' ? page.getByRole('searchbox').last() :
			composer(page).or(page.getByRole('button', { name: /立即设置 6 位密码|设置心链密码|输入 6 位密码解锁/ })).first();
		await entry.or(wizard).first().waitFor();
		if (await wizard.isVisible()) {
			await page.getByTestId('modal-window-close').last().click();
			await page.getByTestId('modal-dialog-ok').last().click();
			await wizard.waitFor({ state: 'hidden' });
		}
		await entry.waitFor();
	}

	async function chooseRequestScope(page: Page, account: Awaited<ReturnType<typeof freshAccount>>, senderSession: string) {
		await page.goto(origin + '/chat', { waitUntil: 'domcontentloaded' });
		const next = page.getByTestId('user-setup-continue').last();
		await next.click();
		await page.getByTestId('user-setup-back').first().waitFor();
		await next.click();
		const field = page.getByTestId('setup-chat-scope');
		await expect(field).toContainText('谁可以向我发起私信请求');
		await expect(field).toContainText(account.chatScope === 'mutual' ? '仅相互关注' : '任何人');
		const change = async (label: string, expected: string) => {
			await field.locator('[tabindex="0"]').click();
			await page.getByText(label, { exact: true }).last().click();
			await expect.poll(async () => (await api('i', { i: account.token })).chatScope).toBe(expected);
		};
		await change('没有人', 'none');
		const denied = await api('heartlink/dm/status', { i: senderSession, userId: account.id }, 403);
		expect(denied.error.code).toBe('HEARTLINK_ACCESS_DENIED');
		await change('任何人', 'everyone');
		await page.getByTestId('modal-window-close').last().click();
		await page.getByTestId('modal-dialog-ok').last().click();
		await next.waitFor({ state: 'hidden' });
	}

	async function enable(page: Page, peerId: string) {
		await open(page, '/chat/user/' + peerId);
		await page.getByRole('button', { name: /立即设置 6 位密码|设置心链密码/ }).first().click();
		await codes(page).first().fill(pin);
		await codes(page).nth(1).fill(pin);
		const pass = page.locator('input[autocomplete="current-password"]:visible').last();
		await pass.fill(password!);
		const button = page.getByRole('button', { name: '启用加密心链', exact: true });
		await expect.poll(async () => {
			const field = await pass.boundingBox();
			const action = await button.boundingBox();
			return !!field && !!action && field.y >= 0 && field.y + field.height <= action.y;
		}).toBe(true);
		await button.click();
		await expect(composer(page)).toBeEditable({ timeout: 40000 });
	}

	async function send(page: Page, text: string) {
		await composer(page).fill(text);
		await submit(page).click();
		await expect(composer(page)).toHaveValue('', { timeout: 25000 });
	}

	try {
		const a = await freshAccount(start);
		await delay(1200); // The preview applies the normal sign-in rate limit.
		const b = await freshAccount(start + 1);
		const left = await device(a, 575, 305);
		const right = await device(b, 360, 640);
		const leftStatus = { i: a.token, userId: b.id };
		const rightStatus = { i: b.token, userId: a.id };
		await chooseRequestScope(right, b, a.token);
		// Even a sender who refuses unsolicited requests must be able to receive replies.
		await api('i/update', { i: a.token, chatScope: 'none' });
		await enable(left, b.id);
		await left.setViewportSize({ width: 1024, height: 768 });
		await expect(left.getByText(/对方回复前.*服务器可以读取/)).toBeVisible();
		expect((await api('heartlink/dm/status', leftStatus)).mode).toBe('request');
		const requests: string[] = [];
		await left.context().route('**/api/heartlink/dm/request', async route => {
			const { text, signature, clientMsgId } = route.request().postDataJSON();
			if (text !== firstMessage || !signature) errors.push('invalid request');
			requests.push(clientMsgId);
			if (requests.length !== 1) return route.fallback();
			const accepted = await route.fetch({ maxRedirects: 0 });
			if (accepted.status() !== 200) errors.push('request rejected');
			await route.abort('failed');
		}, { times: 2 });
		await send(left, firstMessage);
		expect(requests.length === 2 && !!requests[0] && requests[0] === requests[1]).toBe(true);
		const requestList = right.getByTestId('dm-requests');
		await expect(requestList).toBeVisible();
		await expect(right.getByText(firstMessage, { exact: false })).toHaveCount(0);
		await requestList.click();
		await right.getByText(firstMessage, { exact: false }).first().click();
		await expect(right.getByText(firstMessage, { exact: true })).toBeVisible();
		await expect(right.getByTestId('dm-plain')).toBeVisible();
		await expect(composer(right)).toBeDisabled();
		await expect(right.getByText(/从你的第一条回复起/)).toBeVisible();
		expect((await api('heartlink/dm/status', rightStatus)).mode).toBe('reply');
		await enable(right, a.id);
		// The initial epoch can be committed while the first reply's attachment is still uploading.
		let interrupt = true;
		await right.context().route('**/heartlink/files/**', route => interrupt ? route.abort('failed') : route.fallback());
		const replyFile = { name: '回信.txt', mimeType: 'text/plain', buffer: Buffer.from('回复附件') };
		await right.locator('input[type=file]').last().setInputFiles(replyFile);
		await composer(right).fill(secondMessage);
		await submit(right).click();
		await right.getByTestId('modal-dialog-ok').last().click();
		await expect(composer(right)).toHaveValue(secondMessage);
		expect((await api('heartlink/dm/status', leftStatus)).mode).toBe('request');
		expect((await api('heartlink/dm/status', rightStatus)).mode).toBe('reply');
		expect(await api('chat/history', { i: b.token, requests: true })).toHaveLength(1);
		await send(left, followUp);
		await expect(right.getByText(followUp, { exact: true })).toBeVisible();
		await expect(right.getByTestId('dm-encrypted')).toHaveCount(0);
		interrupt = false;
		await submit(right).click();
		await expect(composer(right)).toHaveValue('', { timeout: 25000 });
		await expect(left.locator('a[download="' + replyFile.name + '"]')).toBeVisible();
		for (const page of [left, right]) {
			await expect(page.getByText(firstMessage, { exact: true })).toHaveCount(1);
			await expect(page.getByText(secondMessage, { exact: true })).toHaveCount(1);
			await expect(page.getByTestId('dm-plain')).toHaveCount(1);
			await expect(page.getByTestId('dm-encrypted')).toHaveCount(1);
			await expect(page.getByText(/对方回复前|从你的第一条回复起/)).toHaveCount(0);
		}
		expect((await api('heartlink/dm/status', leftStatus)).mode).toBe('encrypted');
		expect((await api('heartlink/dm/status', rightStatus)).mode).toBe('encrypted');
		expect(await api('chat/history', { i: b.token, requests: true })).toHaveLength(0);
		expect(await api('chat/history', { i: b.token, requests: false })).toHaveLength(1);

		const wires: string[] = [];
		await left.context().route('**/api/chat/messages/create-to-user', async route => {
			wires.push(route.request().postDataJSON().wire);
			if (wires.length !== 1) return route.fallback();
			const accepted = await route.fetch({ maxRedirects: 0 });
			if (accepted.status() !== 200) errors.push('first delivery rejected');
			await route.abort('failed');
		}, { times: 2 });
		await send(left, retryMessage);
		expect(wires.length === 2 && !!wires[0] && wires[0] === wires[1]).toBe(true);
		await expect(right.getByText(retryMessage, { exact: true })).toHaveCount(1);

		const buffer = Buffer.from('加密附件'.repeat(80000));
		const name = '预览测试.txt';
		await left.locator('input[type=file]').last().setInputFiles({ name, mimeType: 'text/plain', buffer });
		await send(left, term + '附件');
		const [download] = await Promise.all([right.waitForEvent('download'), right.locator('a[download="' + name + '"]').click()]);
		expect((await readFile(await download.path())).equals(buffer)).toBe(true);
		const rows = await api('chat/messages/user-timeline', { i: a.token, userId: b.id, limit: 10 });
		expect(rows).toHaveLength(5);
		expect(rows.slice(-2).map((row: { text: string; encryptionVersion: number }) => [row.encryptionVersion, row.text]))
			.toEqual([[0, followUp], [0, firstMessage]]);
		for (const row of rows.slice(0, 3)) expect(row.encryptionVersion === 1 && !!row.wire && !row.text && !row.file && !row.fileId).toBe(true);
		await left.context().close();
		// Lose the acknowledgement after all three nodes have activated. Continuing
		// must replay the same journal and preserve the existing encrypted history.
		await right.goto(origin + '/settings/security', { waitUntil: 'domcontentloaded' });
		await right.getByRole('button', { name: /修改 6 位心链密码/ }).first().click();
		await codes(right).first().fill(nextPin);
		await codes(right).nth(1).fill(nextPin);
		const pass = right.locator('input[autocomplete="current-password"]:visible').last();
		await pass.fill(password!);
		const writes: string[] = [];
		await right.context().route('**/api/heartlink/vault/blobs/put', async route => {
			const { opId, pinRelay } = route.request().postDataJSON();
			writes.push(opId);
			if (writes.length > 1) return route.fallback();
			const response = await route.fetch({ maxRedirects: 0 });
			if (!pinRelay || response.status() !== 200 || !(await response.json()).pinReceipts) errors.push('missing rotation receipts');
			await route.abort('failed');
		}, { times: 2 });
		await right.getByRole('button', { name: '确认更换密码', exact: true }).click();
		const resume = right.getByRole('button', { name: '继续上次操作', exact: true });
		await expect(resume).toBeVisible();
		await pass.fill(password!);
		await resume.click();
		await expect(right.getByText(/心链恢复方式已更新/)).toBeVisible({ timeout: 40000 });
		expect(writes.length === 2 && !!writes[0] && writes[0] === writes[1]).toBe(true);
		await right.context().close();

		const restored = await device(b, 375, 700);
		let quorum = false;
		let evaluations = 0;
		await restored.context().route('**/heartlink-vault/v1/nodes/**', route => {
			const path = new URL(route.request().url()).pathname;
			if (path.endsWith('/eval')) evaluations++;
			if (path.includes('/cf/') || (!quorum && path.includes('/vps/'))) return route.fulfill({ status: 503 });
			return route.fallback();
		});
		await open(restored, '/chat');
		await restored.getByRole('searchbox').last().fill(term);
		await restored.getByRole('button', { name: '搜索', exact: true }).last().click();
		await codes(restored).first().fill(nextPin);
		const unlock = restored.getByRole('button', { name: '解锁并同步历史', exact: true });
		await unlock.click();
		await expect(restored.getByText(/心链金库暂不可用/)).toBeVisible();
		expect(evaluations).toBe(0);
		quorum = true;
		await unlock.click();
		await expect(restored.getByText(firstMessage, { exact: true })).toBeVisible({ timeout: 40000 });
		await expect(restored.getByText(secondMessage, { exact: true })).toBeVisible();
		await expect(restored.getByText(retryMessage, { exact: true })).toHaveCount(1);
		expect(evaluations).toBe(2);
		await restored.context().close();

		// A corrected PIN can arrive during the short server cooldown. A fresh
		// status check is required, while the signed backup can be reused.
		const corrected = await device(a, 390, 760);
		let guesses = 0;
		let slotReads = 0;
		corrected.on('request', request => {
			if (request.url().endsWith('/eval')) guesses++;
			if (request.url().endsWith('/heartlink/vault/blobs/get') && request.postDataJSON().kind === 'pin-slot') slotReads++;
		});
		await open(corrected, '/chat/user/' + b.id);
		await corrected.getByRole('button', { name: /输入 6 位密码解锁/ }).first().click();
		const field = codes(corrected).first();
		const verify = corrected.getByRole('button', { name: '解锁并同步历史', exact: true });
		await field.fill(nextPin);
		await verify.click();
		await expect(corrected.getByText(/密码验证未通过，剩余约/)).toBeVisible();
		expect(guesses).toBe(2);
		await field.fill(pin);
		await verify.click();
		await expect(composer(corrected)).toBeEditable({ timeout: 40000 });
		await expect(corrected.getByText(secondMessage, { exact: true })).toBeVisible();
		expect(guesses).toBe(4);
		expect(slotReads).toBe(1);
		expect(errors).toEqual([]);
	} finally {
		await Promise.all(contexts.map(context => context.close()));
	}
});
