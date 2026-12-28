/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { extractUrlFromMfm } from '@/utility/extract-url-from-mfm.js';
import { gameProfilePrefix, gameProfileShareTitle, linkedGameProfile } from '@/utility/game-profile-link.js';
import type { GameProfileLink } from '@/utility/game-profile-link.js';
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
	const nodes = text && (parseAll || text.includes(url + '/articles/read/') || text.includes(gameProfilePrefix)) ? mfm.parse(text) : null;
	const urls: string[] = [];
	let articleId: string | null = null;
	let gameProfile: GameProfileLink | null = null;
	let displayText = text;
	for (const href of nodes ? extractUrlFromMfm(nodes) : []) {
		const article = linkedArticleId(href);
		const profile = linkedGameProfile(href);
		if (!article && !profile) {
			urls.push(href);
			continue;
		}

		// Keep the first article and at most one profile, preferring the share dialog's final link.
		if (article && articleId) continue;
		articleId ??= article;
		const trailing = text === href || text?.endsWith('\n' + href);
		if (profile && (!gameProfile || trailing)) gameProfile = profile;
		// Keep inline links, aliases and any user-written caption intact.
		if (trailing) {
			displayText = text!.slice(0, -href.length).trimEnd();
			if (profile && displayText === gameProfileShareTitle()) displayText = '';
		}
	}
	return {
		displayText,
		parsed: displayText === text ? nodes : displayText ? mfm.parse(displayText) : null,
		articleId,
		gameProfile,
		urls,
	};
}
