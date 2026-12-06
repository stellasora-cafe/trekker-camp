/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import type { MiEmoji } from '@/models/Emoji.js';
import type { Packed } from '@/misc/json-schema.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { EmojiEntityService } from '@/core/entities/EmojiEntityService.js';

export const meta = {
	tags: ['meta'],

	requireCredential: false,
	allowGet: true,
	cacheSec: 3600,

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			emojis: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'object',
					optional: false, nullable: false,
					ref: 'EmojiSimple',
				},
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	private packedCache = new WeakMap<Map<string, MiEmoji>, Packed<'EmojiSimple'>[]>();

	constructor(
		private customEmojiService: CustomEmojiService,
		private emojiEntityService: EmojiEntityService,
	) {
		super(meta, paramDef, async () => {
			const emojiMap = await this.customEmojiService.localEmojisCache.fetch();
			let packed = this.packedCache.get(emojiMap);
			if (!packed) {
				const sorted = Array.from(emojiMap.values()).sort((a, b) => {
					const catA = a.category ?? '';
					const catB = b.category ?? '';
					if (a.category == null && b.category != null) return 1;
					if (a.category != null && b.category == null) return -1;
					if (catA !== catB) return catA < catB ? -1 : 1;
					return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
				});
				packed = await this.emojiEntityService.packSimpleMany(sorted);
				this.packedCache.set(emojiMap, packed);
			}

			return {
				emojis: packed,
			};
		});
	}
}
