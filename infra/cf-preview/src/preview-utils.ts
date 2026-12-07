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

const ROBOTS = 'noindex, nofollow';
const STATUS_HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS };
const GATE_COOKIE = '__Host-camp_preview_gate';
const GATE_AGE = 43_200;
const GATE_ATTRIBUTES = 'HttpOnly; Secure; SameSite=Lax; Path=/';
const ENCODER = new TextEncoder();

export function isHtmlNavigation(request: Request): boolean {
	const { pathname } = new URL(request.url);
	return (request.method === 'GET' || request.method === 'HEAD')
		&& pathname !== '/api' && !pathname.startsWith('/api/')
		&& pathname !== '/streaming' && !request.headers.has('Upgrade')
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

function gateRedirect(next: string, value: string, age: number): Response {
	return new Response(null, {
		status: 303,
		headers: { ...STATUS_HEADERS, Location: next, 'Set-Cookie': `${GATE_COOKIE}=${value}; ${GATE_ATTRIBUTES}; Max-Age=${age}` },
	});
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
	const sig = Uint8Array.from(atob(match[2].replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
	return crypto.subtle.verify('HMAC', key, sig, ENCODER.encode(`${host}:${match[1]}`));
}

export async function withPreviewAccess(
	request: Request,
	token: string | undefined,
	forward: (authorized: Request) => Promise<Response>,
): Promise<Response> {
	if (!token) return forward(request);
	const url = new URL(request.url);
	if (request.method === 'POST' && url.pathname === '/_preview/logout') return gateRedirect('/', '', 0);

	const key = await crypto.subtle.importKey('raw', ENCODER.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
	async function checkToken(candidate: unknown) {
		if (typeof candidate !== 'string') return false;
		const mac = await crypto.subtle.sign('HMAC', key, ENCODER.encode(candidate));
		return crypto.subtle.verify('HMAC', key, mac, ENCODER.encode(token));
	}

	if (request.method === 'POST' && url.pathname === '/_preview/gate') {
		const submission = await readGateSubmission(request);
		const next = safeNext(submission.next, url);
		if (!await checkToken(submission.token)) return gatePage(next, true);
		const exp = Math.floor(Date.now() / 1000) + GATE_AGE;
		const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODER.encode(`${url.host}:${exp}`)));
		const encoded = btoa(String.fromCharCode(...sig)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
		return gateRedirect(next, `${exp}.${encoded}`, GATE_AGE);
	}

	const bearer = /^Bearer (.+)$/i.exec(request.headers.get('Authorization') ?? '');
	const acceptedBearer = bearer !== null && await checkToken(bearer[1]);
	const cookies = (request.headers.get('Cookie') ?? '').split(';').map(cookie => cookie.trim()).filter(Boolean);
	const internalCookie = cookies.find(cookie => cookie.startsWith(GATE_COOKIE + '='));
	if (!acceptedBearer && !(internalCookie && await checkCookie(key, url.host, internalCookie.slice(GATE_COOKIE.length + 1)))) {
		if (isHtmlNavigation(request)) return gatePage(safeNext(url.pathname + url.search, url), false, request.method === 'HEAD');
		return Response.json({ error: 'PREVIEW_AUTH_REQUIRED' }, {
			status: 401, headers: { ...STATUS_HEADERS, 'WWW-Authenticate': 'Bearer realm="camp-preview"' },
		});
	}

	const authorized = new Request(request);
	if (acceptedBearer) authorized.headers.delete('Authorization');
	if (internalCookie) {
		const remaining = cookies.filter(cookie => !cookie.startsWith(GATE_COOKIE + '='));
		if (remaining.length) authorized.headers.set('Cookie', remaining.join('; '));
		else authorized.headers.delete('Cookie');
	}
	return forward(authorized);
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
