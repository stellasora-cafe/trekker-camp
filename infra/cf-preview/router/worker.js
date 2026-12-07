/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Deployed as `trekker-camp-preview-router` on Workers Route `*-tcweb-sscafe.pudcraft.app/*`.
// 1. Keeps `*.pudcraft.app` DNS records untouched (e.g. Vercel sites/artifacts).
// 2. When GitHub OAuth env vars are configured, enforces at Cloudflare Edge (before waking any
//    Preview Container) that visitors are active members of `stellasora-cafe` or maintainers of
//    `stellasora-cafe/trekker-camp`, with full WebSocket `/streaming` support.
// 3. Forwards authorized `https://pr<N>-tcweb-sscafe.pudcraft.app` traffic to the isolated Preview.

const PREVIEW_HOST_RE = /^(pr[1-9][0-9]*-tcweb-sscafe)\.pudcraft\.app$/i;
const AUTH_HOST = 'auth-tcweb-sscafe.pudcraft.app';
const UPSTREAM_SUFFIX = '-trekker-camp-preview.hepudding.workers.dev';
const GITHUB_ORG = 'stellasora-cafe';
const GITHUB_REPO = 'stellasora-cafe/trekker-camp';
const AUTH_COOKIE = '__Host-camp_preview_gh_auth';
const STATE_COOKIE = '__Host-camp_oauth_state';
const SESSION_TTL_SEC = 43_200; // 12 hours
const TICKET_TTL_SEC = 60;
const STATE_TTL_SEC = 300;
const ENCODER = new TextEncoder();
const ROBOTS = { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' };

function b64urlEncode(bytes) {
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function b64urlDecode(str) {
	const padded = str.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (str.length % 4)) % 4);
	return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

async function importHmacKey(secret) {
	return crypto.subtle.importKey('raw', ENCODER.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signPayload(secret, payload) {
	const key = await importHmacKey(secret);
	const body = b64urlEncode(ENCODER.encode(JSON.stringify(payload)));
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODER.encode(body)));
	return `${body}.${b64urlEncode(sig)}`;
}

async function verifyPayload(secret, token) {
	if (typeof token !== 'string') return null;
	const dot = token.indexOf('.');
	if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
	const body = token.slice(0, dot);
	const sigStr = token.slice(dot + 1);
	try {
		const key = await importHmacKey(secret);
		const ok = await crypto.subtle.verify('HMAC', key, b64urlDecode(sigStr), ENCODER.encode(body));
		if (!ok) return null;
		const parsed = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
		if (!parsed || typeof parsed.exp !== 'number' || parsed.exp <= Math.floor(Date.now() / 1000)) return null;
		return parsed;
	} catch {
		return null;
	}
}

async function constantTimeMatches(secret, candidate) {
	if (!secret || typeof candidate !== 'string') return false;
	const key = await importHmacKey(secret);
	const mac = await crypto.subtle.sign('HMAC', key, ENCODER.encode(candidate));
	return crypto.subtle.verify('HMAC', key, mac, ENCODER.encode(secret));
}

function safeNext(value) {
	if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(value)) {
		return '/';
	}
	return value;
}

function getCookie(request, name) {
	const raw = request.headers.get('cookie') ?? '';
	for (const part of raw.split(';')) {
		const trimmed = part.trim();
		if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
	}
	return null;
}

function stripCookie(request, name) {
	const raw = request.headers.get('cookie');
	if (!raw) return null;
	const kept = raw.split(';').map(p => p.trim()).filter(p => p && !p.startsWith(`${name}=`));
	return kept.length ? kept.join('; ') : null;
}

function isHtmlNavigation(request) {
	const { pathname } = new URL(request.url);
	return (request.method === 'GET' || request.method === 'HEAD')
		&& pathname !== '/api' && !pathname.startsWith('/api/')
		&& pathname !== '/streaming' && !request.headers.has('upgrade')
		&& (request.headers.get('accept') ?? '').toLowerCase().includes('text/html');
}

function htmlPage(title, heading, message, status = 403) {
	return new Response(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; font: 100%/1.6 system-ui, sans-serif }
  body { min-height: 100vh; margin: 0; display: grid; place-items: center; background: light-dark(#f1f5f3,#101916); color: light-dark(#16352c,#e1f0ea) }
  main { box-sizing: border-box; width: min(30rem,calc(100% - 2rem)); padding: 2rem; border-radius: 1rem; border: 1px solid light-dark(#b3c9bf,#405d52); background: light-dark(#fff,#182722) }
  h1 { margin: 0 0 .75rem; font-size: 1.4rem }
  p { margin: 0 }
</style>
<main><h1>${heading}</h1><p>${message}</p></main>
</html>`, {
		status,
		headers: { ...ROBOTS, 'content-type': 'text/html; charset=utf-8' },
	});
}

async function verifyGitHubAccess(accessToken, fetchImpl) {
	const ghHeaders = {
		authorization: `Bearer ${accessToken}`,
		accept: 'application/vnd.github+json',
		'user-agent': 'trekker-camp-preview-router',
		'x-github-api-version': '2022-11-28',
	};

	const userRes = await fetchImpl('https://api.github.com/user', { headers: ghHeaders });
	if (!userRes.ok) return { allowed: false, login: null };
	const user = await userRes.json();
	const login = typeof user?.login === 'string' ? user.login : null;
	if (!login) return { allowed: false, login: null };

	// 1. Active member of stellasora-cafe organization (works for private memberships with read:org)
	const orgRes = await fetchImpl(`https://api.github.com/user/memberships/orgs/${GITHUB_ORG}`, { headers: ghHeaders });
	if (orgRes.ok) {
		const membership = await orgRes.json();
		if (membership?.state === 'active') return { allowed: true, login };
	}

	// 2. Maintainer / collaborator with push/maintain/admin permission on stellasora-cafe/trekker-camp
	const repoRes = await fetchImpl(`https://api.github.com/repos/${GITHUB_REPO}`, { headers: ghHeaders });
	if (repoRes.ok) {
		const repo = await repoRes.json();
		const perms = repo?.permissions;
		if (perms?.admin || perms?.maintain || perms?.push) return { allowed: true, login };
	}

	return { allowed: false, login };
}

async function handleAuthHost(request, env, fetchImpl) {
	const url = new URL(request.url);
	const oauthReady = Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET && env.GITHUB_OAUTH_COOKIE_SECRET);
	if (!oauthReady) {
		return htmlPage('未启用 GitHub 登录', 'GitHub OAuth 尚未配置', '请先配置 GITHUB_OAUTH_CLIENT_ID、GITHUB_OAUTH_CLIENT_SECRET 与 GITHUB_OAUTH_COOKIE_SECRET。', 503);
	}

	if (url.pathname === '/login') {
		const host = (url.searchParams.get('host') ?? '').toLowerCase();
		if (!PREVIEW_HOST_RE.test(host)) {
			return htmlPage('无效预览域名', '无效的预览地址', '仅允许为旅人营地 PR 预览子域发起 GitHub 认证。', 400);
		}
		const next = safeNext(url.searchParams.get('next') ?? '/');
		const nonce = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
		const stateToken = await signPayload(env.GITHUB_OAUTH_COOKIE_SECRET, {
			kind: 'state',
			nonce,
			host,
			next,
			exp: Math.floor(Date.now() / 1000) + STATE_TTL_SEC,
		});
		const ghAuthUrl = new URL('https://github.com/login/oauth/authorize');
		ghAuthUrl.searchParams.set('client_id', env.GITHUB_OAUTH_CLIENT_ID);
		ghAuthUrl.searchParams.set('redirect_uri', `https://${AUTH_HOST}/callback`);
		ghAuthUrl.searchParams.set('scope', 'read:org');
		ghAuthUrl.searchParams.set('state', stateToken);

		return new Response(null, {
			status: 302,
			headers: {
				...ROBOTS,
				location: ghAuthUrl.toString(),
				'set-cookie': `${STATE_COOKIE}=${nonce}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${STATE_TTL_SEC}`,
			},
		});
	}

	if (url.pathname === '/callback') {
		const code = url.searchParams.get('code');
		const stateParam = url.searchParams.get('state');
		const stateCookie = getCookie(request, STATE_COOKIE);
		const state = await verifyPayload(env.GITHUB_OAUTH_COOKIE_SECRET, stateParam);
		if (!code || !state || state.kind !== 'state' || !stateCookie || stateCookie !== state.nonce || !PREVIEW_HOST_RE.test(state.host)) {
			return htmlPage('认证失败', 'GitHub 认证状态无效或已过期', '请返回预览页面重试登录。', 400);
		}

		const tokenRes = await fetchImpl('https://github.com/login/oauth/access_token', {
			method: 'POST',
			headers: {
				accept: 'application/json',
				'content-type': 'application/json',
				'user-agent': 'trekker-camp-preview-router',
			},
			body: JSON.stringify({
				client_id: env.GITHUB_OAUTH_CLIENT_ID,
				client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
				code,
				redirect_uri: `https://${AUTH_HOST}/callback`,
			}),
		});
		if (!tokenRes.ok) {
			return htmlPage('认证失败', '无法与 GitHub 交换令牌', '请稍后重试。', 502);
		}
		const tokenData = await tokenRes.json();
		if (!tokenData?.access_token) {
			return htmlPage('认证失败', 'GitHub 未返回有效访问令牌', '请返回预览页面重新授权。', 401);
		}

		const { allowed, login } = await verifyGitHubAccess(tokenData.access_token, fetchImpl);
		if (!allowed) {
			return htmlPage(
				'无权访问',
				'无权访问旅人营地 PR 预览',
				`当前 GitHub 账号${login ? `（@${login}）` : ''}不是 ${GITHUB_ORG} 组织成员，也不是 ${GITHUB_REPO} 仓库维护者。`,
				403,
			);
		}

		const ticket = await signPayload(env.GITHUB_OAUTH_COOKIE_SECRET, {
			kind: 'ticket',
			login,
			host: state.host,
			next: safeNext(state.next),
			exp: Math.floor(Date.now() / 1000) + TICKET_TTL_SEC,
		});
		const completeUrl = new URL(`https://${state.host}/_preview/oauth-complete`);
		completeUrl.searchParams.set('ticket', ticket);

		return new Response(null, {
			status: 302,
			headers: {
				...ROBOTS,
				location: completeUrl.toString(),
				'set-cookie': `${STATE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
			},
		});
	}

	return htmlPage('旅人营地 PR 预览认证', '旅人营地 PR 预览认证网关', '请直接访问具体的 PR 预览地址，系统会自动引导 GitHub 组织/维护者登录。', 200);
}

export async function handleRouterRequest(request, env = {}, fetchImpl = fetch) {
	const url = new URL(request.url);
	const hostname = url.hostname.toLowerCase();

	if (hostname === AUTH_HOST) {
		return handleAuthHost(request, env, fetchImpl);
	}

	const match = PREVIEW_HOST_RE.exec(hostname);
	if (!match) {
		return new Response('Not a valid Trekker Camp PR preview host.', {
			status: 404,
			headers: { ...ROBOTS, 'content-type': 'text/plain; charset=utf-8' },
		});
	}

	const oauthEnabled = Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET && env.GITHUB_OAUTH_COOKIE_SECRET);
	if (oauthEnabled) {
		if (request.method === 'POST' && url.pathname === '/_preview/logout') {
			return new Response(null, {
				status: 303,
				headers: {
					...ROBOTS,
					location: '/',
					'set-cookie': `${AUTH_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
				},
			});
		}

		if (request.method === 'GET' && url.pathname === '/_preview/oauth-complete') {
			const ticket = await verifyPayload(env.GITHUB_OAUTH_COOKIE_SECRET, url.searchParams.get('ticket'));
			if (!ticket || ticket.kind !== 'ticket' || ticket.host !== hostname) {
				return htmlPage('认证失效', '登录票据无效或已过期', '请刷新页面重新进行 GitHub 登录。', 401);
			}
			const session = await signPayload(env.GITHUB_OAUTH_COOKIE_SECRET, {
				kind: 'session',
				login: ticket.login,
				host: hostname,
				exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
			});
			return new Response(null, {
				status: 303,
				headers: {
					...ROBOTS,
					location: safeNext(ticket.next),
					'set-cookie': `${AUTH_COOKIE}=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}`,
				},
			});
		}

		// Allow CI smoke checks via Bearer token (if configured) without interactive OAuth
		const bearer = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '');
		const bypassAllowed = Boolean(env.PREVIEW_ACCESS_TOKEN && bearer && await constantTimeMatches(env.PREVIEW_ACCESS_TOKEN, bearer[1]));

		const sessionCookie = getCookie(request, AUTH_COOKIE);
		const session = sessionCookie ? await verifyPayload(env.GITHUB_OAUTH_COOKIE_SECRET, sessionCookie) : null;
		const sessionAllowed = Boolean(session && session.kind === 'session' && session.host === hostname);

		if (!bypassAllowed && !sessionAllowed) {
			if (isHtmlNavigation(request)) {
				const loginUrl = new URL(`https://${AUTH_HOST}/login`);
				loginUrl.searchParams.set('host', hostname);
				loginUrl.searchParams.set('next', safeNext(url.pathname + url.search));
				return new Response(null, { status: 302, headers: { ...ROBOTS, location: loginUrl.toString() } });
			}
			return Response.json({ error: 'GITHUB_OAUTH_REQUIRED' }, { status: 401, headers: ROBOTS });
		}
	}

	const previewSlug = match[1].toLowerCase();
	const upstreamOrigin = `https://${previewSlug}${UPSTREAM_SUFFIX}`;
	const upstreamUrl = new URL(request.url);
	upstreamUrl.protocol = 'https:';
	upstreamUrl.hostname = `${previewSlug}${UPSTREAM_SUFFIX}`;
	upstreamUrl.port = '';

	const headers = new Headers(request.headers);
	headers.set('x-forwarded-host', hostname);
	headers.set('x-forwarded-proto', 'https');
	headers.delete('host');
	if (oauthEnabled) {
		const cleanedCookie = stripCookie(request, AUTH_COOKIE);
		if (cleanedCookie) headers.set('cookie', cleanedCookie);
		else headers.delete('cookie');
	}

	const upstreamReq = new Request(upstreamUrl.toString(), {
		method: request.method,
		headers,
		body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
		redirect: 'manual',
	});

	const resp = await fetchImpl(upstreamReq);
	if (resp.status === 101) return resp;

	const location = resp.headers.get('location');
	if (location?.startsWith(upstreamOrigin)) {
		const nextHeaders = new Headers(resp.headers);
		nextHeaders.set('location', `https://${hostname}${location.slice(upstreamOrigin.length)}`);
		return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: nextHeaders });
	}
	return resp;
}

export default {
	fetch(request, env) {
		return handleRouterRequest(request, env);
	},
};
