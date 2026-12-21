/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { MAX_ARTICLE_TEXT_LENGTH } from '@/const.js';

export const articleRevisionParam = {
	type: 'integer', minimum: 0, maximum: 2147483647,
	description: 'Revision returned by the server. Required when updating, deleting or publishing an existing article draft.',
} as const;

export const articleParam = {
	type: 'object',
	additionalProperties: false,
	properties: {
		title: { type: 'string', maxLength: 100, pattern: '^[^\\r\\n]*$' },
		sourceId: { type: 'string', format: 'misskey:id' },
		sourceRevision: { ...articleRevisionParam, description: 'Published revision matching sourceId. Both are required when editing an article.' },
		intro: { type: 'string', maxLength: 280, description: 'Optional share text kept only in drafts. It does not become part of the published article.' },
		coverId: { type: 'string', format: 'misskey:id', nullable: true },
		fileIds: {
			type: 'array', uniqueItems: true, maxItems: 100,
			items: { type: 'string', format: 'misskey:id' },
		},
		body: { type: 'string', maxLength: MAX_ARTICLE_TEXT_LENGTH },
	},
	required: ['title', 'coverId', 'body'],
} as const;
