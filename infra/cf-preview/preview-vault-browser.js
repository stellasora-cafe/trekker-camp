/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// The preview's own access cookie must accompany same-origin fetch() calls even
// when Misskey or Heartlink explicitly requests credentials: 'omit'. The Worker
// strips the preview cookie before forwarding to Misskey.
{
	const originalFetch = globalThis.fetch.bind(globalThis);
	globalThis.fetch = (input, options) => {
		const origin = globalThis.location?.origin;
		if (origin) {
			const rawUrl = input instanceof Request
				? input.url
				: input instanceof URL
					? input.href
					: typeof input === 'string'
						? input
						: null;
			if (rawUrl !== null) {
				try {
					const url = new URL(rawUrl, globalThis.location.href || origin);
					if (url.origin === origin && (url.protocol === 'https:' || url.protocol === 'http:')) {
						const requested = options?.credentials ?? (input instanceof Request ? input.credentials : undefined);
						if (requested === 'omit') {
							return originalFetch(input, { ...options, credentials: 'same-origin' });
						}
					}
				} catch {
					// Preserve native fetch error handling for invalid URLs.
				}
			}
		}
		return originalFetch(input, options);
	};
}
