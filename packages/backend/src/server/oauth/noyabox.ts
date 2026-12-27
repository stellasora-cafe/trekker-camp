/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/** Native public client. Bind one of these exact loopback listeners before opening the browser. */
export function noyaBoxMetadata(origin: string) {
	return {
		client_id: new URL('/oauth/noyabox.json', origin).href,
		client_uri: new URL('/', origin).href,
		client_name: '尘沙工具箱 / NoyaBox',
		logo_uri: new URL('/client-assets/camp/branding/noyabox-v1.png', origin).href,
		scope: 'read:game-profiles write:game-profiles',
		redirect_uris: [47631, 47632, 47633, 47634, 47635].map(port => `http://127.0.0.1:${port}/callback`),
	};
}
