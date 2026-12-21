/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ArticleService } from '@/core/ArticleService.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['notes'],
	description: 'Get a published article visible to the caller. Only the cover and excerpt are included unless withBody is true.',
	requireCredential: false,
	res: { type: 'object', optional: false, nullable: false, ref: 'Note' },
	errors: {
		noSuchArticle: {
			message: 'No such article.',
			code: 'NO_SUCH_ARTICLE',
			id: 'ae6f623d-30c5-4cb8-8ee4-70c0b2e13f59',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		articleId: { type: 'string', format: 'misskey:id' },
		withBody: { type: 'boolean', default: false },
	},
	required: ['articleId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(private articleService: ArticleService) {
		super(meta, paramDef, async (ps, me) => {
			const article = await this.articleService.show(ps.articleId, me, ps.withBody);
			if (!article) throw new ApiError(meta.errors.noSuchArticle);
			return article;
		});
	}
}
