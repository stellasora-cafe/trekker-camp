/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { entities } from 'misskey-js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { articleUrl } from '@/utility/article-link.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { $i } from '@/i.js';
import { globalEvents } from '@/events.js';
import { mainRouter } from '@/router.js';

export function shareArticle(article: entities.Note, intro = '') {
	return os.post({
		initialText: intro.trim() + '\n\n' + articleUrl(article.id),
		initialVisibility: article.visibility,
		initialCw: article.cw ?? undefined,
		articleShareId: article.id,
		instant: true,
	});
}

export function articleMenu(event: MouseEvent, article: entities.Note) {
	const url = articleUrl(article.id);
	os.popupMenu([{
		icon: 'ti ti-link',
		text: i18n.ts.copyLink,
		action: () => copyToClipboard(url),
	}, typeof navigator.share === 'function' ? {
		icon: 'ti ti-share',
		text: i18n.ts.share,
		action: () => navigator.share({ url, title: article.cw ?? article.article?.title }).catch(() => {}),
	} : null, article.userId === $i?.id ? {
		icon: 'ti ti-edit',
		text: i18n.ts._article.edit,
		action: async () => {
			const { editArticle } = await import('./draft.js');
			await editArticle(article);
		},
	} : null, article.userId === $i?.id || $i?.isModerator || $i?.isAdmin ? {
		icon: 'ti ti-trash',
		text: i18n.ts.delete,
		danger: true,
		action: async () => {
			if ((await os.confirm({ type: 'warning', text: i18n.ts._article.removeArticle })).canceled) return;
			await os.apiWithDialog('articles/delete', { articleId: article.id, revision: article.revision ?? 0 });
			globalEvents.emit('articleUpdated', article.id);
			mainRouter.replaceByPath('/@' + article.user.username + '/articles');
		},
	} : null], event.currentTarget);
}
