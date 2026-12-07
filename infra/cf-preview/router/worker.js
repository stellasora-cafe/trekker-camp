/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Deployed once as `trekker-camp-preview-router` on Workers Route `*-tcweb-sscafe.pudcraft.app/*`.
// Keeps `*.pudcraft.app` DNS records untouched (e.g. Vercel sites/artifacts) while forwarding
// `https://pr<N>-tcweb-sscafe.pudcraft.app` (HTTP + WebSocket) to the isolated Worker Preview.

const PREVIEW_HOST_RE = /^(pr[1-9][0-9]*-tcweb-sscafe)\.pudcraft\.app$/i;
const UPSTREAM_SUFFIX = '-trekker-camp-preview.hepudding.workers.dev';

export default {
	async fetch(request) {
		const url = new URL(request.url);
		const match = PREVIEW_HOST_RE.exec(url.hostname);
		if (!match) {
			return new Response('Not a valid Trekker Camp PR preview host.', {
				status: 404,
				headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow' },
			});
		}
		const previewSlug = match[1].toLowerCase();
		const upstreamOrigin = `https://${previewSlug}${UPSTREAM_SUFFIX}`;
		const upstreamUrl = new URL(request.url);
		upstreamUrl.protocol = 'https:';
		upstreamUrl.hostname = `${previewSlug}${UPSTREAM_SUFFIX}`;
		upstreamUrl.port = '';

		const headers = new Headers(request.headers);
		headers.set('x-forwarded-host', url.hostname);
		headers.set('x-forwarded-proto', 'https');
		headers.delete('host');

		const upstreamReq = new Request(upstreamUrl.toString(), {
			method: request.method,
			headers,
			body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
			redirect: 'manual',
		});

		const resp = await fetch(upstreamReq);
		if (resp.status === 101) return resp;

		const location = resp.headers.get('location');
		if (location?.startsWith(upstreamOrigin)) {
			const nextHeaders = new Headers(resp.headers);
			nextHeaders.set('location', `https://${url.hostname}${location.slice(upstreamOrigin.length)}`);
			return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: nextHeaders });
		}
		return resp;
	},
};
