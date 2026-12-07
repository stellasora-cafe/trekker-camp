/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// The preview's own Access cookie must accompany same-origin vault RPCs.
// Misskey's vault proxy forwards only the protocol headers to the vault nodes.
{
	const fetchVault = globalThis.fetch.bind(globalThis);
	globalThis.fetch = (input, options) => {
		if (input instanceof Request && options?.credentials === 'omit') {
			const url = new URL(input.url);
			if (url.origin === globalThis.location.origin && url.pathname.startsWith('/heartlink-vault/v1/nodes/')) {
				return fetchVault(input, { ...options, credentials: 'same-origin' });
			}
		}
		return fetchVault(input, options);
	};
}
