/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export interface PreviewHealth {
	status: 'ready' | 'starting' | 'error';
	previewUrl: string;
	running: boolean;
	lastError: string | null;
}

export interface PreviewAccessEnv {
	PREVIEW_ACCESS_TOKEN?: string;
	GITHUB_OAUTH_CLIENT_ID?: string;
	GITHUB_OAUTH_CLIENT_SECRET?: string;
	GITHUB_OAUTH_COOKIE_SECRET?: string;
	GITHUB_OAUTH_AUTH_HOST?: string;
}

const ROBOTS = 'noindex, nofollow';
const STATUS_HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS };
const OAUTH_HEADERS = { ...STATUS_HEADERS, 'Referrer-Policy': 'no-referrer' };
const PARENT_HOST = /^trekker-camp-preview\.[a-z0-9-]+\.workers\.dev$/i;
const PREVIEW_HOST = /^pr[1-9][0-9]*-(trekker-camp-preview\.[a-z0-9-]+\.workers\.dev)$/i;
const GITHUB_ORG = 'stellasora-cafe';
const GITHUB_REPO = 'stellasora-cafe/trekker-camp';
const AUTH_COOKIE = '__Host-camp_preview_gh_auth';
const STATE_COOKIE = '__Host-camp_oauth_state';
const GATE_COOKIE = '__Host-camp_preview_gate';
const GATE_AGE = 43_200;
const STATE_AGE = 300;
const TICKET_AGE = 60;
const GATE_ATTRIBUTES = 'HttpOnly; Secure; SameSite=Lax; Path=/';
const ENCODER = new TextEncoder();

export function isHtmlNavigation(request: Request): boolean {
	const { pathname } = new URL(request.url);
	return (request.method === 'GET' || request.method === 'HEAD')
		&& pathname !== '/api' && !pathname.startsWith('/api/')
		&& pathname !== '/streaming' && pathname !== '/_preview/health' && !request.headers.has('Upgrade')
		&& (request.headers.get('Accept') ?? '').toLowerCase().includes('text/html');
}

export function containerRequest(request: Request, previewUrl?: string): Request {
	const publicUrl = new URL(previewUrl || request.url);
	const internalUrl = new URL(request.url);
	internalUrl.protocol = 'http:';
	internalUrl.host = 'container';
	internalUrl.port = '';
	const forwarded = new Request<unknown, CfProperties>(internalUrl, new Request(request, { redirect: 'manual' }));
	forwarded.headers.delete('Host');
	forwarded.headers.delete('Forwarded');
	forwarded.headers.delete('Cf-Access-Client-Id');
	forwarded.headers.delete('Cf-Access-Client-Secret');
	forwarded.headers.delete('Cf-Access-Jwt-Assertion');
	forwarded.headers.set('X-Forwarded-Host', publicUrl.host);
	forwarded.headers.set('X-Forwarded-Proto', 'https');
	forwarded.headers.set('X-Forwarded-Port', '443');
	forwarded.headers.delete('X-Forwarded-For');
	const clientIp = request.headers.get('CF-Connecting-IP');
	if (clientIp) forwarded.headers.set('X-Forwarded-For', clientIp);
	return forwarded;
}

export function robotsResponse(response: Response): Response {
	if (response.status === 101) return response;
	const result = new Response(response.body, response);
	result.headers.set('X-Robots-Tag', ROBOTS);
	return result;
}

export function healthResponse(health: PreviewHealth): Response {
	const headers = new Headers(STATUS_HEADERS);
	if (health.status !== 'ready') headers.set('Retry-After', '3');
	return Response.json(health, { status: health.status === 'ready' ? 200 : 503, headers });
}

export function unavailableResponse(request: Request, health: PreviewHealth): Response {
	if (!isHtmlNavigation(request)) return healthResponse(health);
	return new Response(request.method === 'HEAD' ? null : BOOT_PAGE, {
		status: 503,
		headers: {
			...STATUS_HEADERS,
			'Content-Type': 'text/html; charset=utf-8',
			'Retry-After': '3',
		},
	});
}

function safeNext(value: unknown, url: URL): string {
	if (typeof value !== 'string' || !value.startsWith('/') || /[\\\u0000-\u0020\u007f]/.test(value)) return '/';
	const next = URL.parse(value, url);
	if (!next || next.origin !== url.origin || value.startsWith('//') || next.pathname.startsWith('//')) return '/';
	return next.pathname + next.search + next.hash;
}

function escapeHtml(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function gatePage(next: string, failed = false, head = false): Response {
	return new Response(head ? null : `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>团队预览 · 旅人营地</title>
<style>
  :root { color-scheme: light dark; font: 100%/1.6 system-ui, sans-serif }
  body { min-height: 100vh; margin: 0; display: grid; place-items: center; background: light-dark(#f1f5f3,#101916) }
  main { box-sizing: border-box; width: min(27rem,calc(100% - 2rem)); padding: 2rem;
         background: light-dark(#fff,#182722); border: 1px solid light-dark(#b3c9bf,#405d52); border-radius: 1rem }
  h1 { margin: 0 0 1rem; font-size: 1.5rem }
  form { display: grid; gap: .65rem }
  input, button { box-sizing: border-box; width: 100%; padding: .65rem .8rem; font: inherit; border-radius: .5rem }
  button { color: white; background: #24654f; border: 0; cursor: pointer }
</style>
<main>
  <h1>旅人营地 · 团队预览</h1>
  ${failed ? '<p role="alert">访问令牌无效，请重试。</p>' : ''}
  <form method="post" action="/_preview/gate">
    <label for="token">访问令牌</label>
    <input id="token" name="token" type="password" autocomplete="current-password" required>
    <input name="next" type="hidden" value="${escapeHtml(next)}">
    <button type="submit">解锁预览</button>
  </form>
</main>
</html>`, {
		status: 401,
		headers: {
			...STATUS_HEADERS,
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
		},
	});
}

function authRedirect(next: string, status: 302 | 303, cookie?: string): Response {
	return new Response(null, {
		status,
		headers: { ...OAUTH_HEADERS, Location: next, ...(cookie ? { 'Set-Cookie': cookie } : {}) },
	});
}

function authCookie(name: string, value: string, age: number): string {
	return `${name}=${value}; ${GATE_ATTRIBUTES}; Max-Age=${age}`;
}

function cookiesFrom(request: Request): string[] {
	return (request.headers.get('Cookie') ?? '').split(';').map(cookie => cookie.trim()).filter(Boolean);
}

function cookieValue(cookies: string[], name: string): string | undefined {
	return cookies.find(cookie => cookie.startsWith(`${name}=`))?.slice(name.length + 1);
}

function stripAccessCredentials(request: Request, cookies: string[], name: string, acceptedBearer: boolean): Request {
	const authorized = new Request(request);
	if (acceptedBearer) authorized.headers.delete('Authorization');
	const remaining = cookies.filter(cookie => !cookie.startsWith(`${name}=`));
	if (remaining.length !== cookies.length) {
		if (remaining.length) authorized.headers.set('Cookie', remaining.join('; '));
		else authorized.headers.delete('Cookie');
	}
	return authorized;
}

function importHmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', ENCODER.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function checkToken(key: CryptoKey, token: string, candidate: unknown): Promise<boolean> {
	if (typeof candidate !== 'string') return false;
	const mac = await crypto.subtle.sign('HMAC', key, ENCODER.encode(candidate));
	return crypto.subtle.verify('HMAC', key, mac, ENCODER.encode(token));
}

async function checkBearer(request: Request, token?: string): Promise<boolean> {
	const bearer = /^Bearer (.+)$/i.exec(request.headers.get('Authorization') ?? '');
	return Boolean(bearer && token && await checkToken(await importHmacKey(token), token, bearer[1]));
}

async function readGateSubmission(request: Request): Promise<{ token?: unknown; next?: unknown }> {
	const reader = request.body?.getReader();
	if (!reader) return {};
	try {
		const buffer = new Uint8Array(8192);
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (size + value.length > buffer.length) return {};
			buffer.set(value, size);
			size += value.length;
		}
		const body = new TextDecoder().decode(buffer.subarray(0, size));
		const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
		if (contentType === 'application/json') return JSON.parse(body) ?? {};
		if (contentType === 'application/x-www-form-urlencoded') {
			const form = new URLSearchParams(body);
			return { token: form.get('token'), next: form.get('next') };
		}
		return {};
	} catch {
		return {};
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

async function checkCookie(key: CryptoKey, host: string, value: string): Promise<boolean> {
	const match = /^(\d{1,13})\.([A-Za-z0-9_-]{43})$/.exec(value);
	if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
	return crypto.subtle.verify('HMAC', key, b64urlDecode(match[2]), ENCODER.encode(`${host}:${match[1]}`));
}

async function withTokenAccess(
	request: Request,
	token: string | undefined,
	forward: (authorized: Request) => Promise<Response>,
): Promise<Response> {
	if (!token) return forward(request);
	const url = new URL(request.url);
	if (request.method === 'POST' && url.pathname === '/_preview/logout') {
		return authRedirect('/', 303, authCookie(GATE_COOKIE, '', 0));
	}

	const key = await importHmacKey(token);
	if (request.method === 'POST' && url.pathname === '/_preview/gate') {
		const submission = await readGateSubmission(request);
		const next = safeNext(submission.next, url);
		if (!await checkToken(key, token, submission.token)) return gatePage(next, true);
		const exp = Math.floor(Date.now() / 1000) + GATE_AGE;
		const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODER.encode(`${url.host}:${exp}`)));
		return authRedirect(next, 303, authCookie(GATE_COOKIE, `${exp}.${b64urlEncode(sig)}`, GATE_AGE));
	}

	const bearer = /^Bearer (.+)$/i.exec(request.headers.get('Authorization') ?? '');
	const acceptedBearer = bearer !== null && await checkToken(key, token, bearer[1]);
	const cookies = cookiesFrom(request);
	const internalCookie = cookieValue(cookies, GATE_COOKIE);
	if (!acceptedBearer && !(internalCookie && await checkCookie(key, url.host, internalCookie))) {
		if (isHtmlNavigation(request)) return gatePage(safeNext(url.pathname + url.search, url), false, request.method === 'HEAD');
		return Response.json({ error: 'PREVIEW_AUTH_REQUIRED' }, {
			status: 401, headers: { ...STATUS_HEADERS, 'WWW-Authenticate': 'Bearer realm="camp-preview"' },
		});
	}

	return forward(stripAccessCredentials(request, cookies, GATE_COOKIE, acceptedBearer));
}

type OAuthPayload = { host: string; exp: number } & (
	{ kind: 'state'; nonce: string; next: string }
	| { kind: 'ticket'; login: string; next: string }
	| { kind: 'session'; login: string }
);

function expiresIn(seconds: number): number {
	return Math.floor(Date.now() / 1000) + seconds;
}

function b64urlEncode(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function b64urlDecode(value: string): Uint8Array {
	return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
}

async function signPayload(key: CryptoKey, payload: OAuthPayload): Promise<string> {
	const body = b64urlEncode(ENCODER.encode(JSON.stringify(payload)));
	const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODER.encode(body)));
	return `${body}.${b64urlEncode(signature)}`;
}

async function verifyPayload(key: CryptoKey, token: string | null | undefined): Promise<OAuthPayload | null> {
	const parts = token?.match(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/);
	if (!parts) return null;
	const [, body, sig] = parts;
	if (!await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), ENCODER.encode(body))) return null;
	const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as OAuthPayload;
	return payload.exp > expiresIn(0) ? payload : null;
}

function oauthPage(heading: string, message: string, status: number): Response {
	return new Response(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading} · 旅人营地</title>
<main><h1>${heading}</h1><p>${message}</p></main>
</html>`, {
		status,
		headers: {
			...OAUTH_HEADERS,
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
		},
	});
}

async function githubLogin(clientId: string, clientSecret: string, code: string, callback: string): Promise<string | null> {
	const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
		method: 'POST',
		headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'trekker-camp-preview' },
		body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback }),
		redirect: 'manual',
		signal: AbortSignal.timeout(10_000),
	});
	if (!tokenResponse.ok) throw new Error('GitHub OAuth token exchange failed.');
	const token = await tokenResponse.json<{ access_token?: string }>();
	if (!token.access_token) throw new Error('GitHub OAuth access token is missing.');

	const headers = {
		Authorization: `Bearer ${token.access_token}`,
		Accept: 'application/vnd.github+json',
		'User-Agent': 'trekker-camp-preview',
		'X-GitHub-Api-Version': '2022-11-28',
	};
	const api = (path: string) => fetch(`https://api.github.com${path}`, {
		headers, redirect: 'manual', signal: AbortSignal.timeout(10_000),
	});
	const user = await api('/user');
	if (!user.ok) return null;
	const { login } = await user.json<{ login?: string }>();
	if (!login) return null;
	const org = await api(`/user/memberships/orgs/${GITHUB_ORG}`);
	if (org.status === 200 && (await org.json<{ state?: string }>()).state === 'active') return login;

	const repo = await api(`/repos/${GITHUB_REPO}`);
	if (repo.status !== 200) return null;
	const { permissions } = await repo.json<{ permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } }>();
	return permissions?.admin || permissions?.maintain || permissions?.push ? login : null;
}

async function handleAuthHost(request: Request, url: URL, env: PreviewAccessEnv): Promise<Response> {
	if (request.method !== 'GET' || (url.pathname !== '/login' && url.pathname !== '/callback')) {
		return oauthPage('旅人营地 PR 预览认证', '请从 PR 预览地址发起 GitHub 登录。', url.pathname === '/' ? 200 : 404);
	}
	const { GITHUB_OAUTH_CLIENT_ID: clientId, GITHUB_OAUTH_CLIENT_SECRET: clientSecret, GITHUB_OAUTH_COOKIE_SECRET: secret } = env;
	if (!clientId || !clientSecret || !secret) return oauthPage('GitHub OAuth 尚未配置', '请联系预览管理员。', 503);

	const callback = `https://${url.hostname}/callback`;
	const key = await importHmacKey(secret);
	if (url.pathname === '/login') {
		const host = (url.searchParams.get('host') ?? '').toLowerCase();
		if (PREVIEW_HOST.exec(host)?.[1] !== url.hostname) {
			return oauthPage('无效的预览地址', '请从当前 Workers 子域的 PR 预览地址发起 GitHub 登录。', 400);
		}
		const state = await signPayload(key, {
			kind: 'state', nonce: crypto.randomUUID(), host, next: safeNext(url.searchParams.get('next'), url), exp: expiresIn(STATE_AGE),
		});
		const authorize = new URL('https://github.com/login/oauth/authorize');
		authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: callback, scope: 'read:org', state }).toString();
		return authRedirect(authorize.href, 302, authCookie(STATE_COOKIE, state, STATE_AGE));
	}

	const code = url.searchParams.get('code');
	const stateParam = url.searchParams.get('state');
	const state = stateParam === cookieValue(cookiesFrom(request), STATE_COOKIE) ? await verifyPayload(key, stateParam) : null;
	if (!code || state?.kind !== 'state' || PREVIEW_HOST.exec(state.host)?.[1] !== url.hostname) {
		return oauthPage('GitHub 认证状态无效或已过期', '请返回预览页面重试登录。', 400);
	}

	let login: string | null;
	try {
		login = await githubLogin(clientId, clientSecret, code, callback);
	} catch {
		return oauthPage('GitHub 登录暂时不可用', '请稍后重试。', 502);
	}
	if (!login) {
		return oauthPage('无权访问旅人营地 PR 预览', `仅限 ${GITHUB_ORG} 的有效组织成员或 ${GITHUB_REPO} 的仓库维护者。`, 403);
	}
	const ticket = await signPayload(key, {
		kind: 'ticket', login, host: state.host, next: state.next, exp: expiresIn(TICKET_AGE),
	});
	const complete = new URL(`https://${state.host}/_preview/oauth-complete`);
	complete.searchParams.set('ticket', ticket);
	return authRedirect(complete.href, 302, authCookie(STATE_COOKIE, '', 0));
}

async function withOAuthAccess(
	request: Request,
	url: URL,
	secret: string,
	token: string | undefined,
	authHost: string | undefined,
	forward: (authorized: Request) => Promise<Response>,
): Promise<Response> {
	const { hostname, pathname } = url;
	if (request.method === 'POST' && pathname === '/_preview/logout') {
		return authRedirect('/', 303, authCookie(AUTH_COOKIE, '', 0));
	}
	const key = await importHmacKey(secret);
	if (request.method === 'GET' && pathname === '/_preview/oauth-complete') {
		const ticket = await verifyPayload(key, url.searchParams.get('ticket'));
		if (ticket?.kind !== 'ticket' || ticket.host !== hostname) {
			return oauthPage('登录票据无效或已过期', '请返回预览页面重试登录。', 401);
		}
		const session = await signPayload(key, { kind: 'session', host: hostname, login: ticket.login, exp: expiresIn(GATE_AGE) });
		return authRedirect(safeNext(ticket.next, url), 303, authCookie(AUTH_COOKIE, session, GATE_AGE));
	}

	const cookies = cookiesFrom(request);
	const acceptedBearer = await checkBearer(request, token);
	const session = acceptedBearer ? null : await verifyPayload(key, cookieValue(cookies, AUTH_COOKIE));
	if (acceptedBearer || (session?.kind === 'session' && session.host === hostname)) {
		return forward(stripAccessCredentials(request, cookies, AUTH_COOKIE, acceptedBearer));
	}
	if (authHost && PARENT_HOST.test(authHost) && isHtmlNavigation(request)) {
		const login = new URL(`https://${authHost}/login`);
		login.searchParams.set('host', hostname);
		login.searchParams.set('next', safeNext(pathname + url.search, url));
		return authRedirect(login.href, 302);
	}
	return Response.json({ error: 'GITHUB_OAUTH_REQUIRED' }, { status: 401, headers: OAUTH_HEADERS });
}

export async function withPreviewAccess(
	request: Request,
	env: PreviewAccessEnv,
	forward: (authorized: Request) => Promise<Response>,
): Promise<Response> {
	const url = new URL(request.url);
	if (PARENT_HOST.test(url.hostname)) return handleAuthHost(request, url, env);
	const preview = PREVIEW_HOST.exec(url.hostname);
	const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (!preview && !loopback) return new Response(null, { status: 404, headers: STATUS_HEADERS });
	const { GITHUB_OAUTH_COOKIE_SECRET: secret, PREVIEW_ACCESS_TOKEN: token } = env;
	if (secret) return withOAuthAccess(request, url, secret, token, preview?.[1] ?? env.GITHUB_OAUTH_AUTH_HOST, forward);
	if (token || loopback) return withTokenAccess(request, token, forward);
	return Response.json({ error: 'GITHUB_OAUTH_REQUIRED' }, { status: 401, headers: OAUTH_HEADERS });
}

const BOOT_PAGE = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>预览环境正在启动 · 旅人营地</title>
<style>
  :root { color-scheme: light dark; font: 100%/1.6 system-ui, sans-serif }
  body { display: grid; min-height: 100vh; margin: 0; place-items: center;
         background: light-dark(#f1f5f3,#101916); color: light-dark(#16352c,#e1f0ea) }
  main { box-sizing: border-box; width: min(32rem,calc(100% - 2rem)); padding: clamp(1.5rem,5vw,3rem);
         border: 1px solid light-dark(#b3c9bf,#405d52); border-radius: 1rem;
         background: light-dark(#fff,#182722) }
  h1 { margin: .35rem 0 .75rem; font-size: clamp(1.4rem,6vw,2rem); line-height: 1.25 }
  p { margin: 0 }
  small { color: light-dark(#386350,#a4ceba) }
</style>
<main>
  <small>旅人营地 · Trekker Camp</small>
  <h1>预览环境正在冷启动…</h1>
  <p id="status" role="status">正在启动服务并执行数据库迁移。就绪后页面会自动刷新。</p>
  <noscript>请稍候手动刷新页面。</noscript>
</main>
<script>
  const status = document.getElementById('status');
  async function poll() {
    try {
      const response = await fetch('/_preview/health', { cache: 'no-store' });
      const health = await response.json();
      if (response.ok && health.status === 'ready') { location.reload(); return; }
      status.textContent = health.status === 'error'
        ? '启动遇到问题，页面会继续重试。'
        : '正在启动服务并执行数据库迁移。就绪后页面会自动刷新。';
    } catch {
      status.textContent = '正在重新连接预览环境…';
    }
    setTimeout(poll, 2000);
  }
  setTimeout(poll, 2000);
</script>
</html>`;
