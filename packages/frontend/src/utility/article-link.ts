/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { extractUrlFromMfm } from '@/utility/extract-url-from-mfm.js';
import { url } from '@@/js/config.js';

export function articlePath(id: string) {
	return `/articles/read/${id}`;
}

export function articleUrl(id: string) {
	return url + articlePath(id);
}

// Never turn an external, lookalike host or a draft URL into a local article preview.
export function linkedArticleId(link: string): string | null {
	if (!link.startsWith(url + '/articles/read/')) return null;
	return /^\/articles\/read\/([a-zA-Z0-9_-]{1,32})\/?(?:[?#].*)?$/.exec(link.slice(url.length))?.[1] ?? null;
}

export function notePreview(text: string | null, parseAll = true) {
	const nodes = text && (parseAll || text.includes(url + '/articles/read/')) ? mfm.parse(text) : null;
	const urls = nodes ? extractUrlFromMfm(nodes) : [];
	const link = urls.find(href => linkedArticleId(href) != null);
	// Only replace a standalone final URL. Keep inline links, aliases and code samples intact.
	const trailing = Boolean(link && (text === link || text?.endsWith('\n' + link)));
	const displayText = trailing ? text!.slice(0, -link!.length).trimEnd() : text;
	return {
		displayText,
		parsed: trailing ? (displayText ? mfm.parse(displayText) : null) : nodes,
		articleId: link ? linkedArticleId(link) : null,
		urls: urls.filter(href => linkedArticleId(href) == null),
	};
}
