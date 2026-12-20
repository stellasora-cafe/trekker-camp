/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export const packedNoteArticleSchema = {
	type: 'object',
	optional: true, nullable: false,
	properties: {
		body: { type: 'string', optional: true, nullable: false },
		discussionId: { type: 'string', optional: true, nullable: false, format: 'id' },
		sourceId: { type: 'string', optional: true, nullable: false, format: 'id' },
		sourceRevision: { type: 'number', optional: true, nullable: false },
		intro: { type: 'string', optional: true, nullable: false },
		length: { type: 'number', optional: false, nullable: false },
		title: { type: 'string', optional: false, nullable: false },
		coverId: { type: 'string', optional: false, nullable: true, format: 'id' },
	},
} as const;
