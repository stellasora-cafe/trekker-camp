/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import previewGitHub, { previewTarget } from '../ci/github-preview.cjs';
import { previewApps, workersDevUrl } from '../ci/cloudflare-preview.mjs';
import {
	containerRequest, healthResponse, isHtmlNavigation, robotsResponse, unavailableResponse,
} from '../src/preview-utils.ts';

const previewUrl = 'https://pr51-tcweb-sscafe.pudcraft.app';
const health = { status: 'starting', previewUrl, running: true, lastError: null };

test('PR numbers map to stable preview names, URLs and environments', () => {
	assert.deepEqual(previewTarget('51'), {
		number: 51, name: 'pr51-tcweb-sscafe', url: previewUrl, environment: 'preview/pr-51',
	});
	for (const invalid of ['0', '051', '1/2', ' 51', '9007199254740992', '']) {
		assert.throws(() => previewTarget(invalid));
	}
});

test('navigation excludes APIs, upgrades and non-idempotent requests', () => {
	const request = (path, init = {}) => new Request(`${previewUrl}${path}`, {
		headers: { Accept: 'text/html,application/xhtml+xml' }, ...init,
	});
	assert.equal(isHtmlNavigation(request('/notes/123')), true);
	assert.equal(isHtmlNavigation(request('/', { method: 'HEAD' })), true);
	assert.equal(isHtmlNavigation(request('/api/meta')), false);
	assert.equal(isHtmlNavigation(request('/streaming')), false);
	assert.equal(isHtmlNavigation(request('/', { headers: { Accept: 'text/html', Upgrade: 'websocket' } })), false);
	assert.equal(isHtmlNavigation(request('/', { method: 'POST' })), false);
});

test('cold navigation gets a polling page and health is explicitly non-cacheable', async () => {
	const request = new Request(previewUrl, { headers: { Accept: 'text/html' } });
	const response = unavailableResponse(request, health);
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('Retry-After'), '3');
	assert.equal(response.headers.get('Cache-Control'), 'no-store');
	assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	const html = await response.text();
	assert.match(html, /预览环境正在冷启动/);
	assert.match(html, /fetch\('\/_preview\/health'/);
	assert.match(html, /setTimeout\(poll, 2000\)/);
	assert.match(html, /location\.reload\(\)/);
	assert.equal(unavailableResponse(new Request(previewUrl, { method: 'HEAD', headers: request.headers }), health).body, null);

	const api = unavailableResponse(new Request(`${previewUrl}/api/meta`), health);
	assert.equal(api.status, 503);
	assert.deepEqual(await api.json(), health);
	const ready = healthResponse({ ...health, status: 'ready' });
	assert.equal(ready.status, 200);
	assert.equal(ready.headers.get('Retry-After'), null);
});

test('container forwarding preserves requests and normalizes the public host and protocol', async () => {
	const request = new Request(`${previewUrl}/api/echo?param=1`, {
		method: 'POST',
		headers: {
			Host: 'incorrect.example',
			'X-Forwarded-Proto': 'http',
			'X-Forwarded-For': '192.0.2.1',
			'CF-Connecting-IP': '192.0.2.2',
			'CF-Access-Client-Secret': 'service-token',
			Cookie: 'session=example',
		},
		body: 'request payload',
	});
	const forwarded = containerRequest(request);
	assert.equal(forwarded.url, 'http://container/api/echo?param=1');
	assert.equal(forwarded.method, 'POST');
	assert.equal(forwarded.redirect, 'manual');
	assert.equal(forwarded.headers.get('X-Forwarded-Proto'), 'https');
	assert.equal(forwarded.headers.get('X-Forwarded-Host'), 'pr51-tcweb-sscafe.pudcraft.app');
	assert.equal(forwarded.headers.get('X-Forwarded-For'), '192.0.2.2');
	assert.equal(forwarded.headers.get('CF-Access-Client-Secret'), null);
	assert.equal(forwarded.headers.get('Cookie'), 'session=example');
	assert.equal(await forwarded.text(), 'request payload');
});

test('WebSocket 101 remains the original response and HTTP preserves cookies', async () => {
	const upgrade = Object.freeze({ status: 101 });
	assert.equal(robotsResponse(upgrade), upgrade);
	const forwarded = containerRequest(new Request(`${previewUrl}/streaming`, {
		headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'preview' },
	}));
	assert.equal(forwarded.headers.get('Upgrade'), 'websocket');
	assert.equal(forwarded.headers.get('Sec-WebSocket-Protocol'), 'preview');
	const response = robotsResponse(new Response('body', {
		headers: [['Set-Cookie', 'first=1'], ['Set-Cookie', 'second=2']],
	}));
	assert.deepEqual(response.headers.getSetCookie(), ['first=1', 'second=2']);
	assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	assert.equal(await response.text(), 'body');
});

test('uses the stable workers.dev alias when available and accepts only URL origins', () => {
	const fallback = 'https://pr51-tcweb-sscafe-trekker-camp-preview.example.workers.dev';
	const deployment = { urls: ['https://snapshot-trekker-camp-preview.example.workers.dev'] };
	assert.equal(workersDevUrl({ preview: { urls: [previewUrl, fallback] }, deployment }), fallback);
	assert.equal(workersDevUrl({ preview: { urls: [previewUrl] }, deployment }), deployment.urls[0]);
	assert.equal(workersDevUrl({ preview: { urls: [`${fallback}/token`, 'https://workers.dev.bad.example'] } }), undefined);
});

test('cleanup selects only the named Preview’s applications', () => {
	const apps = [
		{ id: 'production', name: 'trekker-camp-preview-camppreviewcontainer' },
		{ id: 'other-pr', name: 'trekker-camp-preview_pr510-tcweb-sscafe_CampPreviewContainer' },
		{ id: 'other-worker', name: 'other_pr51-tcweb-sscafe_CampPreviewContainer' },
		{ id: 'this-pr', name: 'trekker-camp-preview_pr51-tcweb-sscafe_CampPreviewContainer' },
	];
	assert.deepEqual(previewApps(apps, 'pr51-tcweb-sscafe').map(app => app.id), ['this-pr']);
});

test('a superseded build and a reopened cleanup do not request a remote mutation', async () => {
	const repo = { owner: 'stellasora-cafe', repo: 'trekker-camp' };
	const head = { repo: { full_name: 'stellasora-cafe/trekker-camp' }, sha: 'current' };
	const github = { rest: { pulls: { get: async () => ({ data: { state: 'open', head } }) } } };
	const outputs = new Map();
	const notices = [];
	const context = { repo, payload: { pull_request: { head } } };
	const core = { setOutput: (name, value) => outputs.set(name, value), notice: value => notices.push(value) };
	const env = { PR_NUMBER: '51', HEAD_SHA: 'superseded' };
	const workflow = previewGitHub({ github, context, core, env });
	await workflow.resolve('deploy');
	await workflow.resolve('delete');
	assert.equal(outputs.size, 0);
	assert.equal(notices.length, 2);
});

test('deployment uses the PR head and publishes a native environment URL on success', async () => {
	const statuses = [];
	const comments = [];
	let deployment;
	const github = {
		rest: {
			issues: { createComment: async params => comments.push(params) },
			repos: {
				createDeployment: async params => { deployment = params; return { data: { id: 7 } }; },
				createDeploymentStatus: async params => statuses.push(params),
			},
		},
		paginate: { iterator: async function* () { yield { data: [] }; } },
	};
	const context = {
		serverUrl: 'https://github.com', runId: 33, payload: {},
		repo: { owner: 'stellasora-cafe', repo: 'trekker-camp' },
	};
	const outputs = new Map();
	const core = { setOutput: (name, value) => outputs.set(name, value) };
	const env = { PR_NUMBER: '51', HEAD_SHA: 'commit', DEPLOYMENT_ID: '7', RESULT: 'success' };
	const workflow = previewGitHub({ github, context, core, env });
	await workflow.begin();
	await workflow.finish();
	assert.equal(deployment.ref, 'commit');
	assert.equal(deployment.environment, 'preview/pr-51');
	assert.equal(deployment.transient_environment, true);
	assert.equal(deployment.auto_merge, false);
	assert.deepEqual(deployment.required_contexts, []);
	assert.equal(outputs.get('deployment_id'), 7);
	assert.deepEqual(statuses.map(item => item.state), ['in_progress', 'success']);
	assert.equal(statuses[1].environment_url, previewUrl);
	assert.match(comments[0].body, /\*\*Building\.\.\.\*\*/);
	assert.match(comments[1].body, /\*\*Ready\*\*/);
});

test('cleanup inactivates deployments and updates the existing bot comment', async () => {
	const statuses = [];
	const updated = [];
	const repos = {
		listDeployments() {},
		listDeploymentStatuses: async ({ deployment_id }) => ({
			data: [{ state: deployment_id === 1 ? 'inactive' : 'success' }],
		}),
		createDeploymentStatus: async params => statuses.push(params),
	};
	const issues = {
		listComments() {},
		updateComment: async params => updated.push(params),
	};
	const github = {
		rest: { repos, issues },
		paginate: {
			async *iterator(method, params) {
				if (method === repos.listDeployments) {
					assert.equal(params.environment, 'preview/pr-51');
					yield { data: [{ id: 1 }, { id: 2 }] };
					return;
				}
				assert.equal(params.issue_number, 51);
				yield { data: [
					{ id: 5, user: { login: 'reviewer' }, body: '<!-- trekker-camp-cf-preview -->' },
					{ id: 6, user: { login: 'github-actions[bot]' }, body: '<!-- trekker-camp-cf-preview -->' },
				] };
			},
		},
	};
	const context = {
		serverUrl: 'https://github.com', runId: 33, payload: { pull_request: {} },
		repo: { owner: 'stellasora-cafe', repo: 'trekker-camp' },
	};
	const env = { PR_NUMBER: '51', HEAD_SHA: 'commit', RESULT: 'success' };
	await previewGitHub({ github, context, env }).cleanup();
	assert.deepEqual(statuses.map(s => [s.deployment_id, s.state]), [[2, 'inactive']]);
	assert.equal(updated[0].comment_id, 6);
	assert.match(updated[0].body, /Cleaned up · 已随 PR 关闭回收/);
});
