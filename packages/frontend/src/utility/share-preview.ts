/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { url } from '@@/js/config.js';
import { hasVisibleContent, previewArtwork, profilePreview, publicCardForLink } from '@/pages/user/game-profile.js';
import type { ShareTarget } from '@/utility/share.js';
import type { SharePoster } from '@/utility/share-poster.js';
import { articleUrl } from '@/utility/article-link.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { notePoster } from '@/utility/share-poster.js';

export function shareLink(target: ShareTarget): string {
	switch (target.kind) {
		case 'note': return url + '/notes/' + target.noteId;
		case 'article': return articleUrl(target.articleId);
		case 'clip': return url + '/clips/' + target.id;
		case 'gallery': return url + '/gallery/' + target.id;
		default: return target.url;
	}
}

// Never use signed-in timelines or the desktop offline cache to determine what can be exported.
export async function publicPreview(target: ShareTarget, signal: AbortSignal): Promise<SharePoster | null> {
	const link = shareLink(target);
	switch (target.kind) {
		case 'note': {
			const note = await misskeyApi('notes/show', { noteId: target.noteId }, null, signal, 'network-only');
			const model = note.id === target.noteId ? notePoster(note, link) : null;
			if (model?.gameProfile) {
				// Re-run this anonymous lookup on save/copy too. A card can be withdrawn without editing the post.
				const { userId, cardId } = model.gameProfile.link;
				const result = await misskeyApi('game-profiles/show', {
					userId, cardId, audience: 'public', summary: true,
				}, null, signal, 'network-only').catch(() => null);
				if (signal.aborted) return null;
				if (!result) model.gameProfile.failed = true;
				const card = result && publicCardForLink(result.profiles, cardId);
				if (card && hasVisibleContent(card)) {
					model.gameProfile.view = profilePreview(card, await previewArtwork(card));
				}
			}
			return model;
		}
		case 'article': {
			// The public excerpt and cover are sufficient, even for long articles.
			const article = await misskeyApi('articles/show', { articleId: target.articleId }, null, signal, 'network-only');
			return article.id === target.articleId && article.article ? notePoster(article, link) : null;
		}
		case 'clip': {
			const clip = await misskeyApi('clips/show', { clipId: target.id }, null, signal, 'network-only');
			if (clip.id !== target.id || !clip.isPublic) return null;
			return { kind: 'clip', url: link, title: clip.name, text: clip.description ?? undefined };
		}
		case 'gallery': {
			const post = await misskeyApi('gallery/posts/show', { postId: target.id }, null, signal, 'network-only');
			if (post.id !== target.id) return null;
			if (post.isSensitive) return { kind: 'gallery', url: link, title: post.title };
			const file = post.files?.find(f => f.isSensitive === false && f.type.startsWith('image/'));
			return { kind: 'gallery', url: link, title: post.title, text: post.description ?? undefined, image: file?.thumbnailUrl ?? file?.url };
		}
		case 'profile':
		case 'link': return target;
	}
}
