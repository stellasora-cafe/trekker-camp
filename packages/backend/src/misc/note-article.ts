/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import type { NoteArticle } from '@/models/Note.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';

export const articleDraftConflict = {
	message: 'The article draft has changed. Reload it or save your changes as a separate draft.',
	code: 'ARTICLE_DRAFT_CONFLICT',
	id: '0d650797-145f-440d-b0cf-4e750c7b6ad1',
} as const;

export const articleConflict = {
	message: 'The published article was updated or removed. Your draft has been kept.',
	code: 'ARTICLE_CONFLICT',
	id: '8de43781-6bb2-4bbf-a37b-049d8775818f',
} as const;

export const invalidArticle = {
	message: 'Invalid article content, cover or post options.',
	code: 'INVALID_ARTICLE',
	id: '53d9a93b-2615-42c5-969e-5c822b3db90b',
} as const;

export function articleMetadata(input: Omit<NoteArticle, 'length'> & { body: string }): NoteArticle {
	return {
		title: input.title, intro: input.intro, coverId: input.coverId, length: Array.from(input.body).length,
		sourceId: input.sourceId, sourceRevision: input.sourceRevision,
	};
}

export function validateArticle(article: NoteArticle, files: Pick<MiDriveFile, 'id' | 'type'>[], data: {
	replyId?: string | null;
	renoteId?: string | null;
	channelId?: string | null;
	visibility?: string;
	isActuallyScheduled?: boolean;
	hasPoll?: boolean;
}) {
	if ((article.sourceId == null) !== (article.sourceRevision == null) || data.replyId || data.renoteId || data.channelId || data.isActuallyScheduled || data.hasPoll || data.visibility === 'specified' ||
		(article.coverId != null && !files.some(file => file.id === article.coverId && file.type.startsWith('image/')))) {
		throw new IdentifiableError(invalidArticle.id, invalidArticle.message);
	}
}

export function articleExcerpt(nodes: mfm.MfmNode[]): string {
	let excerpt = '';

	function visit(children: mfm.MfmNode[]) {
		for (const node of children) {
			if (excerpt.length >= 320) break;
			if (node.type === 'fn' && (node.props.name === 'img' || node.props.name === 'potentials')) continue;
			if (node.type === 'text') excerpt += node.props.text.slice(0, 322);
			else if (node.type === 'blockCode' || node.type === 'inlineCode') excerpt += node.props.code.slice(0, 322);
			else if (node.children?.length) visit(node.children);
			else excerpt += mfm.toString(node).slice(0, 322);
		}
	}

	visit(nodes);
	return Array.from(excerpt.replace(/\s+/g, ' ').trim()).slice(0, 160).join('');
}

export function previewFileIds(note: { article: NoteArticle | null; fileIds: string[] }): string[] {
	if (!note.article) return note.fileIds;
	return note.article.coverId && note.fileIds.includes(note.article.coverId) ? [note.article.coverId] : [];
}
